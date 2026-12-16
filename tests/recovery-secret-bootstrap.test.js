import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createContextStore } from '../src/context/store.js'
import { createProductionSecurity, createCredentialRecoverySecretStore, RECOVERY_SECRET_CREDENTIAL_KEY } from '../src/context/production-security.ts'

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-recovery-bootstrap-'))
  const contextStore = createContextStore({ dbPath: path.join(dir, 'context.db') })
  const records = new Map()
  const credentials = { modifyRecord: async (key, updater) => { const current = records.get(key); const next = await updater(current); if (next === undefined) return current; records.set(key, next); return next } }
  const store = createCredentialRecoverySecretStore(credentials)
  return { dir, contextStore, records, store }
}
async function close(contextStore) { await contextStore.close?.() }

test('first startup securely persists and reuses recovery secret without plaintext vault leakage', async t => {
  const f = fixture()
  t.after(async () => { await close(f.contextStore); rmSync(f.dir, { recursive: true, force: true }) })
  const directory = path.join(f.dir, 'security')
  const first = await createProductionSecurity({ contextStore: f.contextStore, directory, recoverySecretStore: f.store })
  const secret = first.recoverySecret, vaultId = first.identity.vaultId, root = first.public.rootPublicKey
  assert.ok(secret)
  assert.equal(first.generatedRecoverySecret, true)
  await first.close()
  const second = await createProductionSecurity({ contextStore: f.contextStore, directory, recoverySecretStore: f.store })
  assert.equal(second.identity.vaultId, vaultId)
  assert.equal(second.public.rootPublicKey, root)
  assert.equal(second.recoverySecret, secret)
  assert.equal(second.generatedRecoverySecret, false)
  await second.close()
  assert.equal(f.records.get(RECOVERY_SECRET_CREDENTIAL_KEY).payload.secret, secret)
  for (const file of readdirSync(directory)) assert.equal(readFileSync(path.join(directory, file), 'utf8').includes(secret), false, file)
})

test('explicit recovery secret is actually used for vault creation and later authentication', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-explicit-recovery-'))
  const contextStore = createContextStore({ dbPath: path.join(dir, 'context.db') })
  t.after(async () => { await close(contextStore); rmSync(dir, { recursive: true, force: true }) })
  const secret = Buffer.alloc(32, 42).toString('base64url'), directory = path.join(dir, 'security')
  const first = await createProductionSecurity({ contextStore, directory, recoverySecret: secret })
  const identity = first.identity
  assert.equal(first.recoverySecret, secret)
  assert.equal(first.generatedRecoverySecret, false)
  await first.close()
  const second = await createProductionSecurity({ contextStore, directory, recoverySecret: secret })
  assert.equal(second.identity.vaultId, identity.vaultId)
  await second.close()
  await assert.rejects(createProductionSecurity({ contextStore, directory, recoverySecret: Buffer.alloc(32, 43).toString('base64url') }), { code: 'VAULT_AUTHENTICATION_FAILED' })
})

test('missing secure store fails before creating vault or roster', async t => {
  const f = fixture()
  t.after(async () => { await close(f.contextStore); rmSync(f.dir, { recursive: true, force: true }) })
  const directory = path.join(f.dir, 'security')
  await assert.rejects(createProductionSecurity({ contextStore: f.contextStore, directory }), { code: 'RECOVERY_SECRET_REQUIRED' })
  assert.equal(existsSync(path.join(directory, 'key-vault.json')), false)
  assert.equal(existsSync(path.join(directory, 'device-roster.json')), false)
})

test('secure store write failure is atomic and leaves no vault or roster', async t => {
  const f = fixture()
  t.after(async () => { await close(f.contextStore); rmSync(f.dir, { recursive: true, force: true }) })
  const directory = path.join(f.dir, 'security')
  const store = { read: async () => undefined, write: async () => { throw Object.assign(new Error('secure storage denied'), { code: 'STORE_WRITE_DENIED' }) } }
  await assert.rejects(createProductionSecurity({ contextStore: f.contextStore, directory, recoverySecretStore: store }), { code: 'STORE_WRITE_DENIED' })
  assert.equal(existsSync(path.join(directory, 'key-vault.json')), false)
  assert.equal(existsSync(path.join(directory, 'device-roster.json')), false)
})

test('lost secure-store record with an existing vault fails closed without overwriting the vault secret', async t => {
  const f = fixture()
  t.after(async () => { await close(f.contextStore); rmSync(f.dir, { recursive: true, force: true }) })
  const directory = path.join(f.dir, 'security')
  const first = await createProductionSecurity({ contextStore: f.contextStore, directory, recoverySecretStore: f.store })
  const secret = first.recoverySecret, vaultId = first.identity.vaultId
  await first.close()
  const lostStore = { read: async () => undefined, write: async () => { throw new Error('must not overwrite') } }
  await assert.rejects(createProductionSecurity({ contextStore: f.contextStore, directory, recoverySecretStore: lostStore }), { code: 'RECOVERY_SECRET_REQUIRED' })
  assert.equal(f.records.get(RECOVERY_SECRET_CREDENTIAL_KEY).payload.secret, secret, 'original persisted secret untouched')
  const reopened = await createProductionSecurity({ contextStore: f.contextStore, directory, recoverySecret: secret })
  assert.equal(reopened.identity.vaultId, vaultId)
  await reopened.close()
})
