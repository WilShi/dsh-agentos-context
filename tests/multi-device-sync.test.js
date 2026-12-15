import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DeviceRosterManager,
  MultiDeviceChain,
  RecoverySession,
  compareVersionVectors,
  createRecoveryChallenge,
  createSyncRecord,
  deviceKey,
  verifyRecoveryBundle,
} from '../src/context/multi-device/index.ts'
import {
  generateDeviceKeyPair,
  generateRootKeyPair,
} from '../src/context/e2ee.ts'

const VAULT = 'vault:synthetic-multi-device'
const SCOPE = 'local:synthetic-multi-device'
const NOT_AFTER = 4_000_000_000_000

function fixture() {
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
  const chain = device => new MultiDeviceChain({
    vaultId: VAULT,
    device,
    deviceGeneration: 1,
    rootPublicKey: root.rootPublicKey,
    now,
    ...manager.trustBundle(),
  })
  return { clock, now, root, alice, bob, manager, a: chain(alice), b: chain(bob) }
}

function synchronize(source, destination) {
  const batch = source.changes(destination.getCursor())
  if (batch.records.length) destination.ingest(batch)
  return batch
}

function authentication(f, deviceId, generation, nonce) {
  const challenge = createRecoveryChallenge({
    root: f.root,
    vaultId: VAULT,
    deviceId,
    newDeviceGeneration: generation,
    issuedAt: f.now(),
    ttlMs: 60_000,
    nonce,
  })
  return { challenge, deviceId, deviceGeneration: generation }
}

test('two synthetic devices converge with signed heads and merged version vectors', () => {
  const f = fixture()
  const aKey = deviceKey('device:alice', 1)
  const bKey = deviceKey('device:bob', 1)
  f.a.append({ memoryId: 'memory:a1', text: 'alpha one' })
  f.a.append({ memoryId: 'memory:a2', text: 'alpha two' })
  f.b.append({ memoryId: 'memory:b1', text: 'bob one' })
  assert.equal(compareVersionVectors(f.a.versionVector, f.b.versionVector), 'concurrent')

  synchronize(f.a, f.b)
  synchronize(f.b, f.a)
  assert.equal(f.a.payloadDigest(), f.b.payloadDigest())
  assert.deepEqual(f.a.versionVector, { [aKey]: 2, [bKey]: 1 })
  assert.deepEqual(f.b.versionVector, f.a.versionVector)
  assert.equal(compareVersionVectors(f.a.versionVector, f.b.versionVector), 'equal')
  assert.equal(f.a.currentHeads.find(head => head.deviceId === 'device:bob').sequence, 1)
  assert.equal(f.b.currentHeads.find(head => head.deviceId === 'device:alice').digest, f.a.ownRecords.at(-1).digest)

  const empty = f.a.changes(f.a.getCursor())
  assert.equal(empty.records.length, 0)
  assert.equal(empty.complete, true)
})

test('replay, same-sequence fork, predecessor mismatch and old SyncHead are rejected atomically', () => {
  const f = fixture()
  const first = f.a.append({ value: 'original-one' }).record
  const second = f.a.append({ value: 'original-two' }).record
  const batch = f.a.changes(null)
  f.b.ingest(batch)
  const before = f.b.payloadDigest()
  assert.throws(() => f.b.ingest(batch), { code: 'REPLAY_REJECTED' })
  assert.equal(f.b.payloadDigest(), before)

  const fork = createSyncRecord({
    vaultId: VAULT,
    device: f.alice,
    deviceGeneration: 1,
    sequence: 1,
    previousDigest: first.previousDigest,
    payload: { value: 'validly-signed-competing-fork' },
    versionVector: { [deviceKey('device:alice', 1)]: 1 },
    roster: f.manager.roster,
    recordedAt: first.recordedAt,
  })
  assert.throws(() => f.b.ingest([fork]), { code: 'FORK_DETECTED' })
  assert.equal(f.b.payloadDigest(), before)

  const badPredecessor = createSyncRecord({
    vaultId: VAULT,
    device: f.alice,
    deviceGeneration: 1,
    sequence: 3,
    previousDigest: 'f'.repeat(64),
    payload: { value: 'bad-predecessor' },
    versionVector: { [deviceKey('device:alice', 1)]: 3 },
    roster: f.manager.roster,
    recordedAt: second.recordedAt + 1,
  })
  assert.throws(() => f.b.ingest([badPredecessor]), { code: 'PREDECESSOR_DIGEST_MISMATCH' })
  assert.equal(f.b.payloadDigest(), before)

  const oldHead = f.a.currentHeads.find(head => head.deviceId === 'device:alice')
  const newer = f.a.append({ value: 'third' })
  f.b.ingest({ records: [newer.record], heads: [newer.head], complete: true })
  const afterNewHead = f.b.payloadDigest()
  assert.throws(() => f.b.ingest({ records: [], heads: [oldHead], complete: true }), { code: 'HEAD_ROLLBACK' })
  assert.equal(f.b.payloadDigest(), afterNewHead)
})

test('demotion and revocation bind new writes to the latest signed roster and ledger', () => {
  const f = fixture()
  const unsent = f.a.append({ value: 'valid-under-epoch-one' }).record
  const demoted = f.manager.publish([
    { device: f.alice, deviceGeneration: 1, role: 'reader' },
    { device: f.bob, deviceGeneration: 1, role: 'writer' },
  ], { notAfter: NOT_AFTER })
  assert.equal(demoted.roster.revocationCounter, 1)
  f.a.adoptTrust(f.manager.trustBundle())
  f.b.adoptTrust(f.manager.trustBundle())
  assert.throws(() => f.a.append({ value: 'reader-cannot-write' }), { code: 'DEVICE_READ_ONLY' })
  assert.throws(() => f.b.ingest([unsent]), { code: 'ROSTER_ROLLBACK' })
  assert.doesNotThrow(() => f.b.append({ value: 'writer-still-writes' }))

  const revoked = f.manager.publish([
    { device: f.alice, deviceGeneration: 1, role: 'reader', status: 'revoked' },
    { device: f.bob, deviceGeneration: 1, role: 'writer' },
  ], { notAfter: NOT_AFTER })
  assert.equal(revoked.roster.revocationCounter, 2)
  f.a.adoptTrust(f.manager.trustBundle())
  assert.throws(() => f.a.append({ value: 'revoked-cannot-write' }), { code: 'DEVICE_NOT_ACTIVE' })
  assert.throws(() => verifyRecoveryBundle({
    format: 'RecoveryBundle', schemaVersion: 1, challengeId: 'challenge:any',
    ...f.manager.trustBundle(), records: [], heads: [],
  }, {
    rootPublicKey: f.root.rootPublicKey,
    expectedVaultId: VAULT,
    now: f.now(),
    minimumRevocationCounter: 3,
  }), { code: 'REVOCATION_ROLLBACK' })
})

test('stale cursor requires fresh reauthentication and a complete resync; challenge cannot be reused', () => {
  const f = fixture()
  f.a.append({ value: 'one' })
  f.a.append({ value: 'two' })
  f.a.markRetentionFloor('device:alice', 1, 2)
  const staleCursor = {
    format: 'SyncCursor', schemaVersion: 1, versionVector: {},
    retentionEpoch: 0, rosterEpoch: 1, revocationCounter: 0,
  }
  assert.throws(() => f.a.changes(staleCursor), error => {
    assert.equal(error.code, 'CURSOR_REAUTH_REQUIRED')
    assert.equal(error.details.resyncRequired, 'full')
    assert.equal(error.details.reauthenticationRequired, true)
    return true
  })
  const auth = authentication(f, 'device:bob', 1, 'fresh-stale-cursor-nonce')
  const full = f.a.changes(staleCursor, { reauthentication: auth })
  assert.equal(full.mode, 'full')
  assert.equal(full.records.length, 2)
  assert.equal(full.complete, true)
  assert.deepEqual(full.coverage.from, { [deviceKey('device:alice', 1)]: 0 })
  assert.throws(() => f.a.changes(staleCursor, { reauthentication: auth }), { code: 'CHALLENGE_REPLAY' })
  assert.doesNotThrow(() => f.b.ingest(full))
  assert.equal(f.b.payloadDigest(), f.a.payloadDigest())
})

test('new device generation stays read-only until current trust heads and continuous coverage verify', () => {
  const f = fixture()
  f.a.append({ value: 'a1' })
  f.b.append({ value: 'b1' })
  synchronize(f.a, f.b)
  synchronize(f.b, f.a)

  const recoveredBob = generateDeviceKeyPair('device:bob')
  f.manager.publish([
    { device: f.alice, deviceGeneration: 1, role: 'writer' },
    { device: recoveredBob, deviceGeneration: 2, role: 'writer' },
  ], { notAfter: NOT_AFTER })
  f.a.adoptTrust(f.manager.trustBundle())
  const auth = authentication(f, 'device:bob', 2, 'recovery-new-generation-nonce')
  const session = new RecoverySession({
    vaultId: VAULT,
    device: recoveredBob,
    deviceGeneration: 2,
    previousDeviceGeneration: 1,
    rootPublicKey: f.root.rootPublicKey,
    expectedNonce: 'recovery-new-generation-nonce',
    now: f.now,
    ...f.manager.trustBundle(),
  })
  assert.equal(session.mode, 'read-only')
  assert.throws(() => session.append({ value: 'premature' }), { code: 'RECOVERY_READ_ONLY' })

  const bundle = f.a.createRecoveryBundle(auth)
  const truncated = structuredClone(bundle)
  truncated.records = truncated.records.filter(record => !(record.deviceId === 'device:alice' && record.sequence === 1))
  assert.throws(() => session.unlock(truncated, auth), { code: 'HEAD_COVERAGE_GAP' })
  assert.equal(session.mode, 'read-only')

  const coverage = session.unlock(bundle, auth)
  assert.equal(session.verified, true)
  assert.equal(session.mode, 'ready')
  assert.equal(coverage[deviceKey('device:alice', 1)], 1)
  assert.equal(coverage[deviceKey('device:bob', 1)], 1)
  assert.equal(session.records().length, 2)
  assert.doesNotThrow(() => session.append({ value: 'new-generation-write' }))
  assert.equal(session.chain.ownRecords[0].deviceGeneration, 2)
  assert.equal(session.chain.ownRecords[0].sequence, 1)
})
