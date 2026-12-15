import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  DirectSyncChannel,
  DirectWitness,
  HybridSyncTransport,
  MULTI_DEVICE_DISCLOSURES,
  RelayCodec,
  RelayTransport,
  RelayWitnessMonitor,
  RouteIdRotator,
  SyntheticEncryptedRelay,
} from '../src/context/multi-device/index.ts'
import {
  createDeviceRoster,
  createScopeKey,
  generateDeviceKeyPair,
  generateRootKeyPair,
  rotateScopeKey,
} from '../src/context/e2ee.ts'

const VAULT = 'vault:synthetic-relay'
const SCOPE = 'local:synthetic-relay'
const SOURCE = 'source:synthetic-relay'
const NOT_AFTER = 4_000_000_000_000
const SECRET = 'SYNTHETIC_RELAY_PLAINTEXT_NEVER_PUBLIC'

function fixture(options = {}) {
  const root = options.root ?? generateRootKeyPair()
  const alice = options.alice ?? generateDeviceKeyPair('device:relay-alice')
  const bob = options.bob ?? generateDeviceKeyPair('device:relay-bob')
  const roster = options.roster ?? createDeviceRoster({
    root,
    vaultId: VAULT,
    rosterEpoch: options.rosterEpoch ?? 1,
    revocationCounter: options.revocationCounter ?? 0,
    notAfter: NOT_AFTER,
    devices: [
      { device: alice, deviceGeneration: 1, scope: SCOPE },
      { device: bob, deviceGeneration: 1, scope: SCOPE, status: options.bobStatus ?? 'active' },
    ],
  })
  const scopeKey = options.scopeKey ?? createScopeKey({
    roster, rootPublicKey: root.rootPublicKey, scope: SCOPE, source: SOURCE, securityEpoch: 1,
  })
  const routeSecret = randomBytes(32).toString('base64url')
  const rotation = { secret: routeSecret, rotationMs: 10_000, gracePeriods: 1 }
  const aliceRotator = new RouteIdRotator(rotation)
  const bobRotator = new RouteIdRotator(rotation)
  const context = device => ({
    scopeKey, device, deviceGeneration: 1, roster, rootPublicKey: root.rootPublicKey, now: 1000,
  })
  const aliceCodec = new RelayCodec(context(alice), { rotator: aliceRotator })
  const bobCodec = new RelayCodec(context(bob), { rotator: bobRotator })
  const directSecret = randomBytes(32).toString('base64url')
  const monitor = new RelayWitnessMonitor({ slaMs: 50, directSecret })
  const witness = new DirectWitness(directSecret)
  const relay = new SyntheticEncryptedRelay({ monitor })
  relay.register(bobCodec, { witness })
  const transport = new RelayTransport({ codec: aliceCodec, relay, monitor })
  return { root, alice, bob, roster, scopeKey, aliceCodec, bobCodec, monitor, relay, transport }
}

test('ciphertext relay hides application metadata, pads lengths, batches and rotates route IDs', () => {
  const f = fixture()
  const first = f.transport.send([{ kind: 'sync-record', secret: SECRET, value: 'a'.repeat(100) }], 1000)
  const second = f.transport.send([
    { kind: 'sync-record', secret: SECRET, value: 'b'.repeat(500) },
    { kind: 'sync-head', sequence: 2 },
  ], 1001)
  assert.equal(first.bucket, second.bucket, 'nearby sizes share a public length bucket')
  assert.equal(Buffer.from(first.ciphertext, 'base64url').length, first.bucket)
  assert.equal(first.routeId, second.routeId, 'route is stable only inside one rotation epoch')
  const publicView = JSON.stringify(first)
  assert.ok(!publicView.includes(SECRET))
  assert.ok(!publicView.includes('device:relay-alice'))
  assert.ok(!publicView.includes('vault:synthetic-relay'))
  assert.ok(!publicView.includes('wrappedDek'))
  assert.deepEqual(Object.keys(first).sort(), ['authTag', 'bucket', 'ciphertext', 'format', 'nonce', 'routeId', 'schemaVersion', 'witnessId'].sort())

  const earlyDelivered = f.relay.flush(1002)
  assert.equal(earlyDelivered.length, 2)
  const rotated = f.transport.send([{ value: 'next-route-epoch' }], 11_000)
  assert.notEqual(rotated.routeId, first.routeId)
  const rotatedDelivery = f.relay.flush(11_001)
  const delivered = [...earlyDelivered, ...rotatedDelivery]
  assert.equal(delivered.length, 3)
  assert.equal(delivered[0].items[0].secret, SECRET)
  assert.equal(delivered[1].items.length, 2, 'one relay packet carries a batch')
  assert.equal(f.monitor.check(11_002).healthy, true)
  assert.equal(f.monitor.check(11_002).pending.length, 0)
  assert.throws(() => f.bobCodec.open(first, { now: 11_002 }), { code: 'REPLAYED_NONCE' })

  const auditView = JSON.stringify(f.relay.audit)
  assert.ok(!auditView.includes(first.routeId))
  assert.ok(!auditView.includes(first.witnessId))
  assert.ok(!auditView.includes('device:'))
  assert.ok(!auditView.includes(SECRET))
  assert.ok(f.relay.audit.every(entry => Object.keys(entry).sort().join(',') === 'action,at,bucket'))
  assert.ok(MULTI_DEVICE_DISCLOSURES.some(text => text.includes('IP')))
  assert.ok(MULTI_DEVICE_DISCLOSURES.some(text => text.includes('timing')))
  assert.ok(MULTI_DEVICE_DISCLOSURES.some(text => text.includes('approximate ciphertext volume')))
})

test('relay tampering and revoked recipient fail closed before plaintext delivery', () => {
  const f = fixture()
  const packet = f.transport.send([{ secret: SECRET }], 1000)
  const tampered = structuredClone(packet)
  const bytes = Buffer.from(tampered.ciphertext, 'base64url')
  bytes[10] ^= 1
  tampered.ciphertext = bytes.toString('base64url')
  assert.throws(() => f.bobCodec.open(tampered, { now: 1001 }))
  f.relay.suppressNext()
  f.relay.flush(1001)

  const root = generateRootKeyPair()
  const alice = generateDeviceKeyPair('device:relay-alice')
  const bob = generateDeviceKeyPair('device:relay-bob')
  const makeRoster = (epoch, counter, bobStatus = 'active') => createDeviceRoster({
    root, vaultId: VAULT, rosterEpoch: epoch, revocationCounter: counter, notAfter: NOT_AFTER,
    devices: [
      { device: alice, deviceGeneration: 1, scope: SCOPE },
      { device: bob, deviceGeneration: 1, scope: SCOPE, status: bobStatus },
    ],
  })
  const originalRoster = makeRoster(1, 0)
  const originalKey = createScopeKey({ roster: originalRoster, rootPublicKey: root.rootPublicKey, scope: SCOPE, source: SOURCE, securityEpoch: 1 })
  const revokedRoster = makeRoster(2, 1, 'revoked')
  const rotated = rotateScopeKey({ previousKey: originalKey, roster: revokedRoster, rootPublicKey: root.rootPublicKey, securityEpoch: 2, reason: 'revocation' })
  const revoked = fixture({ root, alice, bob, roster: revokedRoster, scopeKey: rotated })
  revoked.transport.send([{ secret: SECRET }], 1000)
  assert.throws(() => revoked.relay.flush(1001), { code: 'DEVICE_NOT_ACTIVE' })
})

test('selective relay suppression is detected by direct nonce witness after SLA', () => {
  const f = fixture()
  const packet = f.transport.send([{ secret: SECRET }], 1000)
  f.relay.suppressNext(1)
  assert.deepEqual(f.relay.flush(1001), [])
  assert.deepEqual(f.monitor.check(1049).pending, [packet.witnessId])
  const status = f.monitor.check(1051)
  assert.equal(status.healthy, false)
  assert.deepEqual(status.timedOut, [packet.witnessId])
  assert.throws(() => f.monitor.assertHealthy(1051), { code: 'WITNESS_TIMEOUT' })
  assert.equal(f.relay.audit.filter(entry => entry.action === 'suppressed').length, 1)
  assert.ok(!JSON.stringify(f.relay.audit).includes(packet.witnessId))
})

test('optional direct LAN/P2P path is preferred and encrypted relay remains fallback', () => {
  const f = fixture()
  let directCalls = 0
  const direct = new DirectSyncChannel({
    kind: 'p2p',
    endpoint(items) { directCalls++; return items },
  })
  const hybrid = new HybridSyncTransport({ direct, relay: f.transport })
  const local = hybrid.send([{ value: 'direct-signed-batch' }], 1000)
  assert.equal(local.via, 'direct')
  assert.equal(directCalls, 1)
  direct.available = false
  const fallback = hybrid.send([{ value: 'relay-fallback' }], 1001)
  assert.equal(fallback.via, 'relay')
  const delivered = f.relay.flush(1002)
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].items[0].value, 'relay-fallback')
  assert.equal(f.monitor.check(1003).healthy, true)
})
