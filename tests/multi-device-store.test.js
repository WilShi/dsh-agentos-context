import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalWriter } from '../src/context/local-writer.js'
import { openSqlite } from '../src/context/sqlite.js'
import {
  PersistentMultiDeviceStore,
} from '../src/context/multi-device-store.ts'
import {
  DeviceRosterManager,
  MultiDeviceChain,
  createRecoveryChallenge,
  createSyncHead,
  createSyncRecord,
  deviceKey,
} from '../src/context/multi-device/index.ts'
import { generateDeviceKeyPair, generateRootKeyPair } from '../src/context/e2ee.ts'

const VAULT = 'vault:synthetic-persistent-multi-device'
const SCOPE = 'local:synthetic-persistent-multi-device'
const NOT_AFTER = 4_000_000_000_000

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-md-persistent-'))
  const clock = { value: 1000 }
  const now = () => clock.value
  const root = generateRootKeyPair()
  const alice = generateDeviceKeyPair('device:alice')
  const bob = generateDeviceKeyPair('device:bob')
  const manager = new DeviceRosterManager({ root, vaultId: VAULT, scope: SCOPE, now })
  manager.publish([
    { device: alice, deviceGeneration: 1, role: 'writer' },
    { device: bob, deviceGeneration: 1, role: 'writer' },
  ], { notAfter: NOT_AFTER })
  const resources = []
  let current
  const open = (name = 'store', incarnation = 'first') => {
    const db = openSqlite(path.join(dir, name + '.sqlite'))
    db.exec('CREATE TABLE IF NOT EXISTS test_domain(id TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT')
    let store
    const writer = createLocalWriter({
      database: db, writerId: 'writer:' + name, incarnationId: 'incarnation:' + name + ':' + incarnation, now,
      commands: {
        'test.domainAndMultiDevice': ({ payload }) => {
          db.run('INSERT INTO test_domain(id,value) VALUES (?,?)', payload.domainId, 'written')
          const result = store.applyInTransaction(payload.operation)
          if (payload.crash) throw new Error('synthetic crash after domain and multi-device writes')
          return result
        },
      },
    })
    store = new PersistentMultiDeviceStore({ database: db, localWriter: writer, vaultId: VAULT, rootPublicKey: root.rootPublicKey, now })
    const resource = { name, db, writer, store, closed: false }
    resources.push(resource)
    current = resource
    return resource
  }
  const close = async resource => {
    if (!resource || resource.closed) return
    resource.closed = true
    await resource.writer.close()
    resource.db.close()
  }
  t.after(async () => {
    for (const resource of resources.reverse()) await close(resource)
    rmSync(dir, { recursive: true, force: true })
  })
  const chain = device => new MultiDeviceChain({
    vaultId: VAULT, device, deviceGeneration: 1, rootPublicKey: root.rootPublicKey, now, ...manager.trustBundle(),
  })
  const authentication = (deviceId = 'device:bob', nonce = 'recovery:' + Math.random()) => ({
    challenge: createRecoveryChallenge({ root, vaultId: VAULT, deviceId, newDeviceGeneration: 1, issuedAt: now(), ttlMs: 60_000, nonce }),
    deviceId, deviceGeneration: 1,
  })
  return { dir, clock, now, root, alice, bob, manager, open, close, chain, authentication, current: () => current }
}

function cursor(vector, overrides = {}) {
  return { format: 'SyncCursor', schemaVersion: 1, versionVector: vector, retentionEpoch: 0, rosterEpoch: 1, revocationCounter: 0, ...overrides }
}

function initialize(resource, manager) {
  resource.store.saveTrust(manager.trustBundle())
  assert.equal(resource.store.loadRoster().rosterDigest, manager.roster.rosterDigest)
  assert.equal(resource.store.getTrustHead().headDigest, manager.ledgerHead.headDigest)
}

test('two-device signed sync, version vectors and heads survive independent restarts', async t => {
  const f = fixture(t)
  const a = f.open('alice'), b = f.open('bob')
  initialize(a, f.manager); initialize(b, f.manager)
  const aChain = f.chain(f.alice), bChain = f.chain(f.bob)
  const a1 = aChain.append({ memoryId: 'memory:a1' })
  const b1 = bChain.append({ memoryId: 'memory:b1' })
  a.store.appendSignedRecord(a1.record, a1.head, { expectedCursor: null, cursor: cursor({ [deviceKey('device:alice', 1)]: 1 }) })
  b.store.appendSignedRecord(b1.record, b1.head, { expectedCursor: null, cursor: cursor({ [deviceKey('device:bob', 1)]: 1 }) })

  const fromA = a.store.changes(b.store.getCursor())
  b.store.ingest(fromA, { expectedCursor: b.store.loadCursor(), cursor: cursor({ [deviceKey('device:alice', 1)]: 1, [deviceKey('device:bob', 1)]: 1 }) })
  const fromB = b.store.changes(a.store.getCursor())
  a.store.ingest(fromB, { expectedCursor: a.store.loadCursor(), cursor: cursor({ [deviceKey('device:alice', 1)]: 1, [deviceKey('device:bob', 1)]: 1 }) })
  assert.equal(a.store.listRecords().length, 2)
  assert.deepEqual(a.store.getVersionVector(), { [deviceKey('device:alice', 1)]: 1, [deviceKey('device:bob', 1)]: 1 })
  assert.deepEqual(a.store.getVersionVector(), b.store.getVersionVector())
  assert.equal(a.store.getHead('device:bob', 1).digest, b1.record.digest)
  assert.equal(b.store.getHead('device:alice', 1).digest, a1.record.digest)

  await f.close(a); await f.close(b)
  const restartedA = f.open('alice', 'restart'), restartedB = f.open('bob', 'restart')
  assert.deepEqual(restartedA.store.snapshot().records, restartedB.store.snapshot().records)
  assert.equal(restartedA.store.snapshot().heads.length, 2)
  assert.equal(restartedA.store.loadTrust().ledgerEntries.length, f.manager.ledgerEntries.length)
  assert.deepEqual(restartedA.store.getVersionVector(), { [deviceKey('device:alice', 1)]: 1, [deviceKey('device:bob', 1)]: 1 })
  assert.throws(() => restartedA.store.ingest(fromB), { code: 'REPLAY_REJECTED' })
})

test('same-sequence different digest fork and exact replay are rejected without advancing head', t => {
  const f = fixture(t)
  const target = f.open()
  initialize(target, f.manager)
  const source = f.chain(f.alice)
  const first = source.append({ value: 'original' })
  target.store.appendSignedRecord(first.record, first.head)
  const originalHead = target.store.getHead('device:alice', 1)
  assert.throws(() => target.store.appendSignedRecord(first.record, first.head), { code: 'REPLAY_REJECTED' })

  const forkRecord = createSyncRecord({
    vaultId: VAULT, device: f.alice, deviceGeneration: 1, sequence: 1,
    previousDigest: first.record.previousDigest, payload: { value: 'validly-signed-fork' },
    versionVector: { [deviceKey('device:alice', 1)]: 1 }, roster: f.manager.roster, recordedAt: first.record.recordedAt,
  })
  const forkHead = createSyncHead({ record: forkRecord, device: f.alice, deviceGeneration: 1, roster: f.manager.roster, issuedAt: first.head.issuedAt + 1 })
  assert.throws(() => target.store.appendSignedRecord(forkRecord, forkHead), { code: 'FORK_DETECTED' })
  assert.equal(target.store.listRecords().length, 1)
  assert.deepEqual(target.store.getHead('device:alice', 1), originalHead)
})

test('cursor CAS survives restart and stale expected values cannot overwrite newer position', async t => {
  const f = fixture(t)
  const opened = f.open()
  initialize(opened, f.manager)
  const signed = f.chain(f.alice).append({ value: 'one' })
  opened.store.appendSignedRecord(signed.record, signed.head)
  const first = cursor({ [deviceKey('device:alice', 1)]: 1 })
  opened.store.compareAndSetCursor(null, first)
  assert.throws(() => opened.store.compareAndSetCursor(null, cursor({})), { code: 'CURSOR_CONFLICT' })
  assert.deepEqual(opened.store.loadCursor(), first)
  await f.close(opened)
  const restarted = f.open('store', 'cursor-restart')
  assert.deepEqual(restarted.store.loadCursor(), first)
  assert.throws(() => restarted.store.compareAndSetCursor(cursor({}), cursor({})), { code: 'CURSOR_CONFLICT' })
  assert.deepEqual(restarted.store.loadCursor(), first)
})

test('revocation and demotion persist trust heads and reject writes under an older roster', t => {
  const f = fixture(t)
  const opened = f.open()
  initialize(opened, f.manager)
  const oldChain = f.chain(f.alice)
  const unsent = oldChain.append({ value: 'valid-only-at-epoch-one' })
  const previousTrust = f.manager.trustBundle()

  f.manager.publish([
    { device: f.alice, deviceGeneration: 1, role: 'reader' },
    { device: f.bob, deviceGeneration: 1, role: 'writer' },
  ], { notAfter: NOT_AFTER })
  opened.store.saveTrust(f.manager.trustBundle())
  assert.equal(opened.store.loadRoster().roster.revocationCounter, 1)
  assert.throws(() => opened.store.appendSignedRecord(unsent.record, unsent.head), { code: 'ROSTER_ROLLBACK' })
  assert.throws(() => createSyncRecord({
    vaultId: VAULT, device: f.alice, deviceGeneration: 1, sequence: 2,
    previousDigest: unsent.record.digest, payload: { value: 'reader-write' },
    versionVector: { [deviceKey('device:alice', 1)]: 2 }, roster: f.manager.roster, recordedAt: f.now(),
  }), { code: 'DEVICE_READ_ONLY' })

  f.manager.publish([
    { device: f.alice, deviceGeneration: 1, role: 'reader', status: 'revoked' },
    { device: f.bob, deviceGeneration: 1, role: 'writer' },
  ], { notAfter: NOT_AFTER })
  opened.store.saveTrust(f.manager.trustBundle())
  assert.equal(opened.store.loadRoster().roster.devices.find(device => device.deviceId === 'device:alice').status, 'revoked')
  assert.equal(opened.store.getTrustHead().revocationCounter, 2)
  assert.throws(() => opened.store.saveTrust(previousTrust), { code: 'TRUST_ROLLBACK' })
  assert.equal(opened.store.getTrustHead().revocationCounter, 2)
})

test('stale cursor requires one challenge and complete resync; challenge stays consumed after restart', async t => {
  const f = fixture(t)
  const opened = f.open()
  initialize(opened, f.manager)
  const chain = f.chain(f.alice)
  const one = chain.append({ value: 'one' }), two = chain.append({ value: 'two' })
  opened.store.appendSignedRecord(one.record, one.head)
  opened.store.appendSignedRecord(two.record, two.head)
  opened.store.markRetentionFloor('device:alice', 1, 2)
  const stale = cursor({}, { retentionEpoch: 0 })
  assert.throws(() => opened.store.compareAndSetCursor(null, stale), { code: 'CURSOR_REAUTH_REQUIRED' })
  assert.throws(() => opened.store.changes(stale), error => {
    assert.equal(error.code, 'CURSOR_REAUTH_REQUIRED')
    assert.equal(error.details.resyncRequired, 'full')
    return true
  })
  const auth = f.authentication('device:bob', 'single-full-resync')
  const full = opened.store.changes(stale, { reauthentication: auth })
  assert.equal(full.mode, 'full')
  assert.equal(full.records.length, 2)
  assert.equal(full.complete, true)
  assert.equal(opened.store.isChallengeConsumed(auth.challenge.challengeId), true)
  assert.throws(() => opened.store.changes(stale, { reauthentication: auth }), { code: 'CHALLENGE_REPLAY' })
  await f.close(opened)
  const restarted = f.open('store', 'challenge-restart')
  assert.equal(restarted.store.isChallengeConsumed(auth.challenge.challengeId), true)
  assert.throws(() => restarted.store.consumeChallenge(auth), { code: 'CHALLENGE_REPLAY' })
})

test('relay nonce and inner event replay records are durable and single-use', async t => {
  const f = fixture(t)
  const opened = f.open()
  opened.store.recordRelayNonce('relay-nonce-one', { eventId: 'relay-event-one' })
  assert.throws(() => opened.store.recordRelayNonce('relay-nonce-one'), { code: 'REPLAYED_NONCE' })
  assert.throws(() => opened.store.recordRelayNonce('relay-nonce-two', { eventId: 'relay-event-one' }), { code: 'REPLAY_REJECTED' })
  await f.close(opened)
  const restarted = f.open('store', 'relay-restart')
  assert.equal(restarted.store.hasRelayNonce('relay-nonce-one'), true)
  assert.equal(restarted.store.getRelayReplay('relay-nonce-one').eventId, 'relay-event-one')
  assert.throws(() => restarted.store.consumeRelayNonce('relay-nonce-one'), { code: 'REPLAYED_NONCE' })
})

test('one LocalWriter command atomically rolls back domain, record, head, cursor, challenge and relay writes', async t => {
  const f = fixture(t)
  const opened = f.open()
  initialize(opened, f.manager)
  const chain = f.chain(f.alice)
  const one = chain.append({ value: 'one' })
  opened.store.appendSignedRecord(one.record, one.head)
  const two = chain.append({ value: 'two' })
  const auth = f.authentication('device:bob', 'atomic-append-challenge')
  const operation = {
    type: 'append', record: two.record, head: two.head,
    expectedCursor: null, cursor: cursor({ [deviceKey('device:alice', 1)]: 2 }),
    reauthentication: auth, relay: { nonce: 'atomic-relay-nonce', eventId: 'atomic-relay-event' },
  }
  const generation = opened.writer.getCommitGeneration()
  assert.throws(() => opened.writer.dispatchSync({
    commandId: 'command:atomic-crash', type: 'test.domainAndMultiDevice',
    payload: { domainId: 'domain:rollback', operation, crash: true },
  }), { code: 'STORE_FAILURE' })
  assert.equal(opened.db.all('SELECT * FROM test_domain').length, 0)
  assert.equal(opened.store.listRecords().length, 1)
  assert.equal(opened.store.getHead('device:alice', 1).sequence, 1, 'head must not advance without its record')
  assert.equal(opened.store.loadCursor(), null)
  assert.equal(opened.store.hasRelayNonce('atomic-relay-nonce'), false)
  assert.equal(opened.store.isChallengeConsumed(auth.challenge.challengeId), false)
  assert.equal(opened.writer.getCommitGeneration(), generation)
  await f.close(opened)

  const restarted = f.open('store', 'atomic-restart')
  assert.equal(restarted.store.listRecords().length, 1)
  restarted.writer.dispatchSync({ commandId: 'command:atomic-replay', type: 'test.domainAndMultiDevice', payload: { domainId: 'domain:committed', operation } })
  assert.equal(restarted.db.all('SELECT * FROM test_domain').length, 1)
  assert.equal(restarted.store.listRecords().length, 2)
  assert.equal(restarted.store.getHead('device:alice', 1).sequence, 2)
  assert.equal(restarted.store.loadCursor().versionVector[deviceKey('device:alice', 1)], 2)
  assert.equal(restarted.store.hasRelayNonce('atomic-relay-nonce'), true)
  assert.equal(restarted.store.isChallengeConsumed(auth.challenge.challengeId), true)
  const commands = restarted.db.all("SELECT kind,status FROM ctx_writer_commands WHERE command_id='command:atomic-replay'")
  assert.deepEqual(commands.map(row => ({ kind: row.kind, status: row.status })), [{ kind: 'test.domainAndMultiDevice', status: 'committed' }])
})
