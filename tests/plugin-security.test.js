import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createWriterCoordinator } from '../src/context/local-writer.js'
import { createContextStore } from '../src/context/store.js'
import { LibKnowledgeStore } from '../src/knowledge-store.js'
import { createProductionSecurity } from '../src/context/production-security.ts'
import { getOrCreateIdentity } from '../src/context/key-vault.ts'
import { applyRemoteBatch, createMutationEvent } from '../src/context/sync.js'
import { createScopeKey, encryptSyncEnvelope, decryptSyncEnvelope } from '../src/context/e2ee.ts'
import { createVaultDisasterRecoveryBackup, verifyRecoveryPackage, restoreRecoveryPackage } from '../src/context/operations.js'

const SCOPE = 'local:plugin-security'
const SOURCE = 'source:plugin-security'
const SECRET = 'SYNTHETIC_SECURITY_PLAINTEXT'
const NOT_AFTER = 4_000_000_000_000

function mutation(identity) {
  return createMutationEvent({
    origin: { vaultId: identity.vaultId, deviceId: identity.device.deviceId, deviceGeneration: 1, sourceId: SOURCE },
    deviceCounter: 1,
    payload: {
      source: { id: SOURCE, scopeId: SCOPE, content: 'synthetic source', kind: 'manual', actorRole: 'human', complete: true, recordedAt: 1000, lineageId: null },
      memory: { id: 'memory:security', scopeId: SCOPE, revision: 1, sourceId: SOURCE, content: SECRET, lifecycle: 'active', recordedAt: 1000 },
      mentions: [], entities: [], relations: [], redirects: [], aliases: [],
    },
  })
}

async function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-plugin-security-'))
  const coordinator = createWriterCoordinator()
  const context = createContextStore({ dbPath: path.join(dir, 'context.db'), coordinator })
  const knowledge = new LibKnowledgeStore({ dbPath: path.join(dir, 'dsh-knowledge.db'), forceBuiltin: true, provider: null, coordinator })
  await knowledge.listDocuments({ scopeId: SCOPE, userId: SCOPE, limit: 1 })
  const legacyPath = path.join(dir, 'memory', 'store.db')
  mkdirSync(path.dirname(legacyPath), { recursive: true })
  const legacy = new DatabaseSync(legacyPath)
  legacy.exec('CREATE TABLE records(id TEXT PRIMARY KEY,value TEXT NOT NULL);')
  legacy.prepare('INSERT INTO records VALUES (?,?)').run('legacy', 'before')
  legacy.close()
  const recoveryStore = { value: undefined, async read() { return this.value }, async write(secret) { this.value = secret } }
  const security = await createProductionSecurity({ contextStore: context, directory: path.join(dir, 'security'), scope: SCOPE, recoverySecretStore: recoveryStore, notAfter: NOT_AFTER })
  t.after(async () => {
    await security.close()
    await Promise.allSettled([knowledge.close(), context.close()])
    await coordinator.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, coordinator, context, knowledge, legacyPath, security }
}

test('production security shares the writer database and exposes only public E2EE state', async t => {
  const f = await fixture(t)
  const { security } = f
  assert.equal(security.syncState.database, f.context.localWriter.database)
  assert.equal(security.generatedRecoverySecret, true)
  assert.ok(security.recoverySecret)
  const publicText = JSON.stringify(security.public)
  assert.equal(publicText.includes(security.recoverySecret), false)
  assert.equal(publicText.includes(security.identity.root.rootPrivateKey), false)
  assert.equal(publicText.includes(security.identity.device.signingPrivateKey), false)
  assert.equal(publicText.includes(security.identity.device.encryptionPrivateKey), false)

  const scopeKey = await security.vault.getScopeKey({ scope: SCOPE, source: SOURCE })
  const event = {
    eventId: 'event:plugin-security',
    origin: { vaultId: security.identity.vaultId, deviceId: security.identity.device.deviceId, deviceGeneration: 1, sourceId: SOURCE },
    payload: { memory: { content: SECRET } },
  }
  const envelope = encryptSyncEnvelope({ event, scopeKey, device: security.identity.device, deviceGeneration: 1, roster: security.identity.roster, rootPublicKey: security.identity.root.rootPublicKey, now: 1000 })
  const decrypted = decryptSyncEnvelope(envelope, { device: security.identity.device, deviceGeneration: 1, roster: security.identity.roster, rootPublicKey: security.identity.root.rootPublicKey, now: 1000 })
  assert.equal(decrypted.payload.memory.content, SECRET)
  assert.equal(JSON.stringify(envelope).includes(SECRET), false)
})

test('production backup carries persistent sync state but never private keys or recovery secret', async t => {
  const f = await fixture(t)
  const { security } = f
  const event = mutation(security.identity)
  const applied = await applyRemoteBatch({
    events: [event], trustedLocal: true,
    localWriter: f.context.localWriter,
    syncState: security.syncState,
    applyRemoteMutation: input => ({ ok: true, status: 'applied', eventId: input.event.eventId, memory: input.event.payload.memory }),
    inboxCursor: 'inbox:plugin-security:1',
  })
  assert.equal(applied.status, 'applied')
  const backup = await createVaultDisasterRecoveryBackup({
    dbPath: path.join(f.dir, 'context.db'),
    knowledgeDbPath: path.join(f.dir, 'dsh-knowledge.db'),
    legacyDbPath: f.legacyPath,
    vectorDbPath: path.join(f.dir, 'context.db.vectors'),
    backupDir: path.join(f.dir, 'backups'),
    recoverySecret: security.recoverySecret,
    syncState: () => security.backupState(),
    casObjects: () => security.securityObjects(),
    recoveryPrerequisites: async () => {
      const current = await security.refresh();
      return { identityRoot: { format: 'ProductionIdentityRoot', vaultId: current.vaultId, rootPublicKey: current.rootPublicKey, deviceId: current.deviceId, deviceGeneration: current.deviceGeneration }, rosterEpoch: current.roster.rosterEpoch, roster: current.roster, retrieval: { schemaVersion: 1 } };
    },
    generatedRecoverySecret: security.generatedRecoverySecret,
    revocationLedger: [],
    localWriter: f.context.localWriter,
    coordinator: f.coordinator,
  })
  assert.equal(backup.manifest.consistency.fenced, true)
  const manifestText = readFileSync(backup.manifestPath, 'utf8')
  const packageText = readFileSync(backup.recoveryPackagePath, 'utf8')
  for (const value of [security.recoverySecret, security.identity.root.rootPrivateKey, security.identity.device.signingPrivateKey, security.identity.device.encryptionPrivateKey]) {
    assert.equal(manifestText.includes(value), false)
    assert.equal(packageText.includes(value), false)
  }
  const verified = await verifyRecoveryPackage({ backupDir: path.join(f.dir, 'backups'), backupId: backup.backupId, recoverySecret: security.recoverySecret })
  assert.equal(verified.ok, true)
  const destinationDir = path.join(f.dir, 'restored')
  await restoreRecoveryPackage({ backupDir: path.join(f.dir, 'backups'), backupId: backup.backupId, recoverySecret: security.recoverySecret, destinationDir })
  const sync = JSON.parse(await readFile(path.join(destinationDir, 'sync-state.json'), 'utf8'))
  assert.equal(sync.outbox.length, 1)
  assert.equal(sync.cursor, 'inbox:plugin-security:1')
  assert.equal(existsSync(path.join(destinationDir, 'security', 'key-vault.json')), true)
  assert.equal(existsSync(path.join(destinationDir, 'security', 'device-roster.json')), true)
  const restoredVault = await getOrCreateIdentity({ directory: path.join(destinationDir, 'security'), recoverySecret: security.recoverySecret, notAfter: NOT_AFTER })
  assert.deepEqual(restoredVault.identity, security.identity)
  await restoredVault.vault.close()
})

test('production security close and reopen preserves identity, roster and persistent events', async t => {
  const f = await fixture(t)
  const { security } = f
  const event = mutation(security.identity)
  await applyRemoteBatch({ events: [event], trustedLocal: true, localWriter: f.context.localWriter, syncState: security.syncState, applyRemoteMutation: input => ({ ok: true, status: 'applied', eventId: input.event.eventId, memory: input.event.payload.memory }) })
  const before = security.public
  await security.close()
  const reopened = await createProductionSecurity({ contextStore: f.context, directory: path.join(f.dir, 'security'), scope: SCOPE, recoverySecret: security.recoverySecret, notAfter: NOT_AFTER })
  assert.deepEqual(reopened.public, before)
  assert.equal(reopened.generatedRecoverySecret, false)
  assert.equal(reopened.syncState.snapshot().events.length, 1)
  await reopened.close()
})
