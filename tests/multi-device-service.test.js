import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalWriter } from '../src/context/local-writer.js'
import { openSqlite } from '../src/context/sqlite.js'
import { PersistentMultiDeviceStore } from '../src/context/multi-device-store.ts'
import { createMultiDeviceService } from '../src/context/multi-device-service.ts'
import { createRecoveryChallenge, deviceKey } from '../src/context/multi-device/index.ts'
import { createDeviceRoster, generateDeviceKeyPair, generateRootKeyPair } from '../src/context/e2ee.ts'

const VAULT = 'vault:synthetic-multi-device-service'
const SCOPE = 'local:synthetic-multi-device-service'
const NOT_AFTER = 4_000_000_000_000

function fixture(t, atomic = false) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-md-service-'))
  const clock = { value: 1000 }
  const now = () => clock.value
  const root = generateRootKeyPair()
  const alice = generateDeviceKeyPair('device:alice')
  const bob = generateDeviceKeyPair('device:bob')
  const roster = devices => createDeviceRoster({
    root, vaultId: VAULT, rosterEpoch: 1, revocationCounter: 0, notAfter: NOT_AFTER,
    devices: devices.map(device => ({ device, deviceGeneration: 1, scope: SCOPE, status: 'active' })),
  })
  const identity = (device, devices = [alice, bob], extra = {}) => ({
    vaultId: VAULT, device, deviceGeneration: 1, roster: roster(devices), ...extra,
  })
  const resources = []
  const open = (name, id, incarnation = 'first') => {
    const db = openSqlite(path.join(dir, name + '.sqlite'))
    if (atomic) db.exec('CREATE TABLE IF NOT EXISTS test_domain(id TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT')
    let service
    const writer = createLocalWriter({
      database: db, writerId: 'writer:' + name, incarnationId: 'incarnation:' + name + ':' + incarnation, now,
      commands: atomic ? {
        'test.domainAndService': ({ payload }) => {
          db.run('INSERT INTO test_domain(id,value) VALUES (?,?)', payload.domainId, 'written')
          const pair = service.createSyncRecordAndHead(payload.payload)
          const result = service.append(pair.record, pair.head, {
            relay: { nonce: 'relay:' + payload.domainId, eventId: 'event:relay:' + payload.domainId },
            inTransaction: true,
          })
          if (payload.crash) throw new Error('synthetic domain rollback')
          return result
        },
      } : {},
    })
    const store = new PersistentMultiDeviceStore({ database: db, localWriter: writer, vaultId: VAULT, rootPublicKey: root.rootPublicKey, now })
    service = createMultiDeviceService({ store, root, identity: id, vaultId: VAULT, scope: SCOPE, now })
    const resource = { name, db, writer, store, service, closed: false }
    resources.push(resource)
    return resource
  }
  const close = async resource => {
    if (!resource || resource.closed) return
    resource.closed = true
    await resource.service.close()
    await resource.writer.close()
    resource.db.close()
  }
  t.after(async () => {
    for (const resource of resources.reverse()) await close(resource)
    rmSync(dir, { recursive: true, force: true })
  })
  const authentication = (deviceId, deviceGeneration, nonce) => ({
    challenge: createRecoveryChallenge({
      root, vaultId: VAULT, deviceId, newDeviceGeneration: deviceGeneration,
      issuedAt: now(), ttlMs: 60_000, nonce,
    }),
    deviceId, deviceGeneration,
  })
  return { dir, clock, now, root, alice, bob, roster, identity, open, close, authentication }
}

function append(service, payload) {
  const pair = service.createSyncRecordAndHead(payload)
  const result = service.append(pair.record, pair.head)
  assert.equal(result.accepted, 1)
  return pair
}

function synchronize(source, destination) {
  const batch = source.changes(destination.getCursor())
  if (batch.records.length || batch.heads.length) destination.ingest(batch)
  return batch
}

test('initialization signs the current roster, persists trust, and hides root private key', async t => {
  const f = fixture(t)
  const a = f.open('alice', f.identity(f.alice))
  assert.equal(a.service.initialized, true)
  assert.equal(a.service.restored, false)
  assert.equal(a.store.loadRoster().format, 'MultiDeviceRoster')
  assert.equal(a.store.loadRoster().roster.rosterEpoch, 1)
  assert.equal(a.store.loadTrust().rosterHistory.length, 1)
  assert.equal(a.store.loadTrust().ledgerEntries.length, 2)
  assert.equal(a.store.getTrustHead().sequence, 2)
  assert.deepEqual(a.service.listDevices().map(device => ({ id: device.deviceId, role: device.role })), [
    { id: 'device:alice', role: 'writer' }, { id: 'device:bob', role: 'writer' },
  ])
  assert.equal(a.service.rootPrivateKey, undefined)
  assert.equal(a.service.root, undefined)
  assert.equal(JSON.stringify(a.service).includes(f.root.rootPrivateKey), false)
  assert.equal(JSON.stringify(a.service.getTrust()).includes('rootPrivateKey'), false)
  assert.equal(JSON.stringify(a.service.listDevices()).includes('PrivateKey'), false)
  assert.throws(() => createMultiDeviceService({
    store: a.store, root: f.root, identity: { ...f.identity(f.alice), vaultId: 'vault:wrong' },
    vaultId: VAULT, scope: SCOPE, now: f.now,
  }), { code: 'VAULT_MISMATCH' })
})

test('two devices converge and restart restores records, heads, history and ledger without re-signing stale identity roster', async t => {
  const f = fixture(t)
  const a = f.open('alice', f.identity(f.alice))
  const b = f.open('bob', f.identity(f.bob))
  const unsaved = a.service.createSyncRecordAndHead({ memoryId: 'memory:not-appended' })
  assert.equal(a.service.listRecords().length, 0, 'pure creation must not advance durable sequence')
  const repeated = a.service.createSyncRecordAndHead({ memoryId: 'memory:not-appended' })
  assert.equal(repeated.record.digest, unsaved.record.digest)

  const a1 = append(a.service, { memoryId: 'memory:a1' })
  const b1 = append(b.service, { memoryId: 'memory:b1' })
  assert.equal(a1.record.sequence, 1)
  assert.equal(b1.record.sequence, 1)
  synchronize(a.service, b.service)
  synchronize(b.service, a.service)
  assert.deepEqual(a.service.getVersionVector(), {
    [deviceKey('device:alice', 1)]: 1, [deviceKey('device:bob', 1)]: 1,
  })
  assert.deepEqual(b.service.getCursor().versionVector, a.service.getCursor().versionVector)
  assert.equal(a.service.getTrust().ledgerHead.sequence, 2)
  assert.equal(a.service.listRecords().length, 2)
  assert.equal(b.service.listRecords().length, 2)
  assert.equal(a.service.listHeads().length, 2)
  assert.equal(a.service.changes(a.service.getCursor()).records.length, 0)

  const trustedDigest = a.service.getTrust().roster.rosterDigest
  const historyDigest = a.service.getTrust().rosterHistory.map(entry => entry.rosterDigest)
  const ledgerDigest = a.service.getTrust().ledgerEntries.map(entry => entry.digest)
  await f.close(a)
  const restarted = f.open('alice', f.identity(f.alice), 'restart')
  assert.equal(restarted.service.restored, true)
  assert.equal(restarted.service.getTrust().roster.rosterDigest, trustedDigest)
  assert.deepEqual(restarted.service.getTrust().rosterHistory.map(entry => entry.rosterDigest), historyDigest)
  assert.deepEqual(restarted.service.getTrust().ledgerEntries.map(entry => entry.digest), ledgerDigest)
  assert.equal(restarted.service.listRecords().length, 2)
  assert.equal(restarted.service.listHeads().length, 2)
  assert.equal(restarted.service.createSyncRecordAndHead({ memoryId: 'memory:a2' }).record.sequence, 2)
})

test('demotion and revocation persist across restart and reject local writes under the current trust', async t => {
  const f = fixture(t)
  const a = f.open('alice', f.identity(f.alice))
  const b = f.open('bob', f.identity(f.bob))
  append(a.service, { memoryId: 'memory:before-demotion' })
  const unsent = a.service.createSyncRecordAndHead({ memoryId: 'memory:valid-only-at-epoch-one' })
  const demoted = a.service.demoteDevice('device:alice', 'reader', { notAfter: NOT_AFTER })
  assert.equal(demoted.roster.roster.rosterEpoch, 2)
  assert.equal(demoted.roster.roster.revocationCounter, 1)
  assert.equal(a.service.listDevices().find(device => device.deviceId === 'device:alice').role, 'reader')
  assert.throws(() => a.service.createSyncRecordAndHead({ value: 'reader-write' }), { code: 'DEVICE_READ_ONLY' })
  b.service.adoptTrust(demoted)
  assert.throws(() => b.service.ingest([unsent.record]), { code: 'ROSTER_ROLLBACK' })

  const revoked = a.service.revokeDevice('device:alice', { notAfter: NOT_AFTER })
  assert.equal(revoked.roster.roster.revocationCounter, 2)
  assert.equal(a.service.listDevices().find(device => device.deviceId === 'device:alice').status, 'revoked')
  assert.throws(() => a.service.createSyncRecordAndHead({ value: 'revoked-write' }), { code: 'DEVICE_NOT_ACTIVE' })
  await f.close(a)

  // Deliberately reopen with the original epoch-one identity roster. Durable
  // epoch-three trust, not that stale roster, is authoritative.
  const restarted = f.open('alice', f.identity(f.alice), 'revoked-restart')
  assert.equal(restarted.service.getTrust().roster.roster.rosterEpoch, 3)
  assert.equal(restarted.service.getTrust().rosterHistory.length, 3)
  assert.equal(restarted.service.getTrust().ledgerEntries.at(-1).action, 'revoke')
  assert.throws(() => restarted.service.createSyncRecordAndHead({ value: 'still-revoked' }), { code: 'DEVICE_NOT_ACTIVE' })
  assert.throws(() => restarted.service.adoptTrust(demoted), { code: 'TRUST_ROLLBACK' })
})

test('new device generation is read-only until challenge-bound complete recovery, then can write and restart', async t => {
  const f = fixture(t)
  const a = f.open('alice', f.identity(f.alice))
  const b = f.open('bob', f.identity(f.bob))
  append(a.service, { memoryId: 'memory:a1' })
  append(b.service, { memoryId: 'memory:b1' })
  synchronize(a.service, b.service)
  synchronize(b.service, a.service)
  const previousRoster = a.service.getTrust().roster.roster
  const recoveredBob = generateDeviceKeyPair('device:bob')
  const generationTrust = a.service.publish([
    { device: f.alice, deviceGeneration: 1, role: 'writer' },
    { device: recoveredBob, deviceGeneration: 2, role: 'writer' },
  ], { notAfter: NOT_AFTER })
  const recoveredIdentity = {
    vaultId: VAULT,
    device: recoveredBob,
    deviceGeneration: 2,
    roster: generationTrust.roster.roster,
    previousDeviceGeneration: 1,
    previousRoster,
    expectedNonce: 'recovery:bob-generation-two',
  }
  const recovered = f.open('bob-recovered', recoveredIdentity)
  assert.equal(recovered.service.mode, 'read-only')
  assert.equal(recovered.service.recoveryStatus().verified, false)
  assert.throws(() => recovered.service.createSyncRecordAndHead({ value: 'premature' }), { code: 'RECOVERY_READ_ONLY' })

  const auth = f.authentication('device:bob', 2, 'recovery:bob-generation-two')
  const bundle = a.service.createRecoveryBundle(auth)
  assert.throws(() => a.service.createRecoveryBundle(auth), { code: 'CHALLENGE_REPLAY' })
  const unlocked = recovered.service.unlockRecovery(bundle, auth)
  assert.equal(unlocked.verified, true)
  assert.equal(unlocked.mode, 'ready')
  assert.equal(recovered.service.listRecords().length, 2)
  assert.doesNotThrow(() => append(recovered.service, { memoryId: 'memory:bob-recovered-write' }))
  assert.throws(() => recovered.service.unlockRecovery(bundle, auth), { code: 'RECOVERY_NOT_REQUIRED' })
  await f.close(recovered)
  const restarted = f.open('bob-recovered', recoveredIdentity, 'recovered-restart')
  assert.equal(restarted.service.mode, 'ready')
  assert.equal(restarted.service.listRecords().length, 3)
  assert.equal(restarted.service.createSyncRecordAndHead({ value: 'next' }).record.sequence, 2)
})

test('stale cursor requires one durable reauthentication and returns full resync coverage', async t => {
  const f = fixture(t)
  const a = f.open('alice', f.identity(f.alice))
  append(a.service, { value: 'one' })
  append(a.service, { value: 'two' })
  a.service.markRetentionFloor('device:alice', 1, 2)
  const stale = {
    format: 'SyncCursor', schemaVersion: 1, versionVector: {},
    retentionEpoch: 0, rosterEpoch: 1, revocationCounter: 0,
  }
  assert.throws(() => a.service.changes(stale), error => {
    assert.equal(error.code, 'CURSOR_REAUTH_REQUIRED')
    assert.equal(error.details.resyncRequired, 'full')
    assert.equal(error.details.reauthenticationRequired, true)
    return true
  })
  const auth = f.authentication('device:bob', 1, 'stale-cursor-full-resync')
  const full = a.service.changes(stale, { reauthentication: auth })
  assert.equal(full.mode, 'full')
  assert.equal(full.complete, true)
  assert.equal(full.records.length, 2)
  assert.deepEqual(full.coverage.from, { [deviceKey('device:alice', 1)]: 0 })
  assert.throws(() => a.service.changes(stale, { reauthentication: auth }), { code: 'CHALLENGE_REPLAY' })
  await f.close(a)
  const restarted = f.open('alice', f.identity(f.alice), 'challenge-restart')
  assert.throws(() => restarted.service.consumeChallenge(auth), { code: 'CHALLENGE_REPLAY' })
})

test('relay replay is durable, service append joins LocalWriter transaction, and close fails closed', async t => {
  const f = fixture(t, true)
  const a = f.open('alice', f.identity(f.alice))
  const replay = a.service.recordRelayNonce('relay:outer-one', { eventId: 'event:relay-inner-one' })
  assert.equal(replay.eventId, 'event:relay-inner-one')
  assert.throws(() => a.service.recordRelayNonce('relay:outer-one'), { code: 'REPLAYED_NONCE' })
  assert.throws(() => a.service.recordRelayNonce('relay:outer-two', { eventId: 'event:relay-inner-one' }), { code: 'REPLAY_REJECTED' })

  assert.throws(() => a.writer.dispatchSync({
    commandId: 'command:service-rollback', type: 'test.domainAndService',
    payload: { domainId: 'domain:rollback', payload: { value: 'rolled-back' }, crash: true },
  }), { code: 'STORE_FAILURE' })
  assert.equal(a.db.all('SELECT * FROM test_domain').length, 0)
  assert.equal(a.service.listRecords().length, 0)
  assert.equal(a.service.listHeads().length, 0)
  assert.doesNotThrow(() => a.service.recordRelayNonce('relay:domain:rollback'))
  a.writer.dispatchSync({
    commandId: 'command:service-commit', type: 'test.domainAndService',
    payload: { domainId: 'domain:commit', payload: { value: 'committed' }, crash: false },
  })
  assert.equal(a.db.all('SELECT * FROM test_domain').length, 1)
  assert.equal(a.service.listRecords().length, 1)
  assert.throws(() => a.service.recordRelayNonce('relay:domain:commit'), { code: 'REPLAYED_NONCE' })
  await f.close(a)
  assert.throws(() => a.service.listDevices(), { code: 'SERVICE_CLOSED' })
  assert.throws(() => a.service.changes(null), { code: 'SERVICE_CLOSED' })
  await a.service.close()
  const restarted = f.open('alice', f.identity(f.alice), 'relay-restart')
  assert.throws(() => restarted.service.recordRelayNonce('relay:outer-one'), { code: 'REPLAYED_NONCE' })
  assert.throws(() => restarted.service.recordRelayNonce('relay:domain:commit'), { code: 'REPLAYED_NONCE' })
  assert.equal(restarted.service.listRecords().length, 1)
})
