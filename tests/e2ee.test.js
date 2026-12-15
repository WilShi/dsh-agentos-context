import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, randomBytes, sign } from 'node:crypto';
import { createMutationEvent } from '../src/context/sync.js';
import {
  E2EE_SECURITY_SEMANTICS,
  createDeviceRoster,
  createReplayGuard,
  createScopeKey,
  decryptSyncEnvelope,
  encryptSyncEnvelope,
  generateDeviceKeyPair,
  generateRootKeyPair,
  getRelayMetadata,
  rotateScopeKey,
  verifyDeviceRoster,
  verifyEncryptedSyncEnvelope,
} from '../src/context/e2ee.ts';

const VAULT = 'vault:synthetic-e2ee';
const SCOPE = 'personal';
const SOURCE = 'source:synthetic-e2ee';
const NOT_AFTER = 4_000_000_000_000;
const SECRET = 'SYNTHETIC_PLAINTEXT_NEVER_FROM_A_REAL_DATABASE';

function fixture() {
  const root = generateRootKeyPair();
  const alice = generateDeviceKeyPair('device:alice');
  const bob = generateDeviceKeyPair('device:bob');
  const base = { root, alice, bob };
  const roster = makeRoster(base);
  return { ...base, roster };
}

function makeRoster(f, options = {}) {
  return createDeviceRoster({
    root: f.root,
    vaultId: VAULT,
    rosterEpoch: options.rosterEpoch ?? 1,
    revocationCounter: options.revocationCounter ?? 0,
    notAfter: options.notAfter ?? NOT_AFTER,
    devices: options.devices ?? [
      { device: f.alice, deviceGeneration: 1, scope: SCOPE },
      { device: f.bob, deviceGeneration: 1, scope: SCOPE },
    ],
  });
}

function makeKey(f, roster = f.roster, securityEpoch = 1, recipients, source = SOURCE) {
  return createScopeKey({
    roster,
    rootPublicKey: f.root.rootPublicKey,
    scope: SCOPE,
    source,
    securityEpoch,
    recipients,
  });
}

function makeEvent(device, deviceGeneration = 1, deviceCounter = 1, content = SECRET, source = SOURCE) {
  return createMutationEvent({
    origin: { vaultId: VAULT, deviceId: device.deviceId, deviceGeneration, sourceId: source },
    deviceCounter,
    payload: {
      source: { id: source, scopeId: SCOPE, content: 'synthetic source ' + deviceCounter, kind: 'manual', actorRole: 'human', complete: true, recordedAt: 1000, lineageId: null },
      memory: { id: 'memory:synthetic-' + deviceCounter, scopeId: SCOPE, revision: 1, sourceId: source, content, lifecycle: 'active', recordedAt: 1000 },
      mentions: [],
      entities: [],
      relations: [],
      redirects: [],
      aliases: [],
    },
  });
}

function encrypt(f, scopeKey = makeKey(f), device = f.alice, deviceGeneration = 1, roster = f.roster, event = makeEvent(device, deviceGeneration)) {
  return encryptSyncEnvelope({
    event,
    scopeKey,
    device,
    deviceGeneration,
    roster,
    rootPublicKey: f.root.rootPublicKey,
  });
}

function decrypt(f, envelope, device = f.bob, deviceGeneration = 1, roster = f.roster, extra = {}) {
  return decryptSyncEnvelope(envelope, {
    device,
    deviceGeneration,
    roster,
    rootPublicKey: f.root.rootPublicKey,
    ...extra,
  });
}

function flipBase64Url(value) {
  const bytes = Buffer.from(value, 'base64url');
  bytes[bytes.length - 1] ^= 1;
  return bytes.toString('base64url');
}

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

// Test-only re-signing proves that AES-GCM remains an independent authentication
// boundary even when the authorized sender signs maliciously modified ciphertext.
function resign(envelope, device) {
  const unsigned = structuredClone(envelope);
  delete unsigned.signature;
  const input = Buffer.concat([
    Buffer.from('agentos-sync-envelope-signature-v1\0'),
    Buffer.from(canonical(unsigned)),
  ]);
  const key = createPrivateKey({
    key: { kty: 'OKP', crv: 'Ed25519', d: device.signingPrivateKey, x: device.signingPublicKey },
    format: 'jwk',
  });
  return { ...unsigned, signature: sign(null, input, key).toString('base64url') };
}

test('E2EE generates separate Ed25519/X25519 device keys and a complete root-signed roster', () => {
  const f = fixture();
  assert.notEqual(f.alice.signingPublicKey, f.alice.encryptionPublicKey);
  for (const value of [f.root.rootPublicKey, f.root.rootPrivateKey, f.alice.signingPrivateKey, f.alice.signingPublicKey, f.alice.encryptionPrivateKey, f.alice.encryptionPublicKey]) {
    assert.equal(Buffer.from(value, 'base64url').length, 32);
  }
  const verified = verifyDeviceRoster(f.roster, { rootPublicKey: f.root.rootPublicKey });
  assert.equal(verified.devices.length, 2);
  for (const entry of verified.devices) {
    assert.deepEqual(Object.keys(entry).sort(), [
      'deviceGeneration', 'deviceId', 'encryptionPublicKey', 'notAfter',
      'revocationCounter', 'rosterEpoch', 'scope', 'signingPublicKey', 'status',
    ].sort());
    assert.equal(entry.rosterEpoch, 1);
    assert.equal(entry.revocationCounter, 0);
    assert.equal(entry.notAfter, NOT_AFTER);
    assert.equal(entry.status, 'active');
    assert.equal(entry.scope, SCOPE);
  }
  assert.ok(!JSON.stringify(f.roster).includes(f.root.rootPrivateKey));
  assert.ok(!JSON.stringify(f.roster).includes(f.alice.signingPrivateKey));
  assert.ok(!JSON.stringify(f.roster).includes(f.alice.encryptionPrivateKey));
});

test('E2EE rejects forged, modified, expired, and rolled-back rosters', () => {
  const f = fixture();
  const modified = structuredClone(f.roster);
  modified.devices[0].scope = 'attacker-controlled';
  assert.throws(() => verifyDeviceRoster(modified, { rootPublicKey: f.root.rootPublicKey }), { code: 'ROSTER_SIGNATURE_INVALID' });

  const attackerRoot = generateRootKeyPair();
  const forged = createDeviceRoster({
    root: attackerRoot,
    vaultId: VAULT,
    rosterEpoch: 99,
    revocationCounter: 99,
    notAfter: NOT_AFTER,
    devices: [{ device: f.alice, deviceGeneration: 1, scope: SCOPE }],
  });
  assert.throws(() => verifyDeviceRoster(forged, { rootPublicKey: f.root.rootPublicKey }), { code: 'ROOT_KEY_MISMATCH' });
  assert.throws(() => verifyDeviceRoster(f.roster, { rootPublicKey: f.root.rootPublicKey, now: NOT_AFTER + 1 }), { code: 'ROSTER_EXPIRED' });
  assert.throws(() => verifyDeviceRoster(f.roster, { rootPublicKey: f.root.rootPublicKey, minimumRosterEpoch: 2 }), { code: 'ROSTER_ROLLBACK' });
  assert.throws(() => verifyDeviceRoster(f.roster, { rootPublicKey: f.root.rootPublicKey, minimumRevocationCounter: 1 }), { code: 'REVOCATION_ROLLBACK' });
});

test('E2EE creates fresh random DEKs and independent X25519/HKDF/AES-GCM wraps per recipient', () => {
  const f = fixture();
  const first = makeKey(f);
  const sameTuple = makeKey(f);
  const otherSource = makeKey(f, f.roster, 1, undefined, 'source:other');
  const otherEpoch = makeKey(f, f.roster, 2);
  assert.equal(first.dek.length, 32);
  assert.equal(first.wrappedKeys.length, 2);
  for (const key of [sameTuple, otherSource, otherEpoch]) {
    assert.notEqual(key.keyId, first.keyId);
    assert.notDeepEqual(key.dek, first.dek);
  }
  assert.equal(new Set(first.wrappedKeys.map(wrap => wrap.ephemeralPublicKey)).size, 2);
  assert.equal(new Set(first.wrappedKeys.map(wrap => wrap.salt)).size, 2);
  assert.equal(new Set(first.wrappedKeys.map(wrap => wrap.nonce)).size, 2);
  for (const wrap of first.wrappedKeys) {
    assert.equal(Buffer.from(wrap.wrappedDek, 'base64url').length, 32);
    assert.equal(Buffer.from(wrap.authTag, 'base64url').length, 16);
    assert.equal(wrap.securityEpoch, 1);
    assert.equal(wrap.rosterEpoch, 1);
    assert.ok(!JSON.stringify(wrap).includes(first.dek.toString('base64url')));
  }
  assert.throws(() => makeKey(f, f.roster, 1, ['device:unknown']), { code: 'UNKNOWN_DEVICE' });
});

test('E2EE encrypts and decrypts a real MutationEvent across devices without exposing plaintext', () => {
  const f = fixture();
  const key = makeKey(f);
  const event = makeEvent(f.alice);
  const envelope = encrypt(f, key, f.alice, 1, f.roster, event);
  assert.equal(envelope.format, 'SyncEnvelope');
  assert.equal(envelope.security.encryption, 'aes-256-gcm');
  assert.equal(envelope.security.keyWrapping, 'x25519-hkdf-sha256');
  assert.equal(envelope.security.signature, 'ed25519');
  assert.equal(Buffer.from(envelope.nonce, 'base64url').length, 12);
  assert.equal(Buffer.from(envelope.signature, 'base64url').length, 64);
  assert.equal(envelope.payload, undefined);
  assert.ok(!JSON.stringify(envelope).includes(SECRET));
  assert.ok(!JSON.stringify(envelope).includes(key.dek.toString('base64url')));

  const verified = verifyEncryptedSyncEnvelope(envelope, { roster: f.roster, rootPublicKey: f.root.rootPublicKey });
  assert.equal(verified.bindingHash, envelope.bindingHash);
  for (const device of [f.alice, f.bob]) {
    const result = decrypt(f, envelope, device);
    assert.deepEqual(result.event, event);
    assert.deepEqual(result.payload, event.payload);
    assert.equal(result.securityEpoch, 1);
  }
  const relayMetadata = getRelayMetadata(envelope);
  assert.equal(relayMetadata.ciphertext, undefined);
  assert.equal(relayMetadata.payload, undefined);
  assert.equal(relayMetadata.eventId, event.eventId);
  assert.ok(E2EE_SECURITY_SEMANTICS.unavoidableDisclosures.some(item => item.includes('IP')));
  assert.ok(E2EE_SECURITY_SEMANTICS.unavoidableDisclosures.some(item => item.includes('timing')));
  assert.ok(E2EE_SECURITY_SEMANTICS.unavoidableDisclosures.some(item => item.includes('sizes')));
  assert.match(E2EE_SECURITY_SEMANTICS.offlinePlaintext, /irrevocable/);
});

test('E2EE rejects ciphertext, tag, wrapping, signature, and bound-metadata tampering', () => {
  const f = fixture();
  const envelope = encrypt(f);
  const mutations = [
    ['ciphertext', value => { value.ciphertext = flipBase64Url(value.ciphertext); }, 'INVALID_SIGNATURE'],
    ['authTag', value => { value.authTag = flipBase64Url(value.authTag); }, 'INVALID_SIGNATURE'],
    ['wrappedDek', value => { value.wrappedKeys[0].wrappedDek = flipBase64Url(value.wrappedKeys[0].wrappedDek); }, 'INVALID_SIGNATURE'],
    ['signature', value => { value.signature = flipBase64Url(value.signature); }, 'INVALID_SIGNATURE'],
    ['eventId', value => { value.eventId = 'event:forged'; }, 'ENVELOPE_BINDING_MISMATCH'],
    ['origin/deviceGeneration', value => { value.origin.deviceGeneration++; }, 'ENVELOPE_BINDING_MISMATCH'],
    ['rosterEpoch', value => { value.rosterEpoch++; }, 'ENVELOPE_BINDING_MISMATCH'],
    ['securityEpoch', value => { value.securityEpoch++; }, 'ENVELOPE_BINDING_MISMATCH'],
    ['nonce', value => { value.nonce = randomBytes(12).toString('base64url'); }, 'ENVELOPE_BINDING_MISMATCH'],
    ['payloadHash', value => { value.payloadHash = '0'.repeat(64); }, 'ENVELOPE_BINDING_MISMATCH'],
    ['bindingHash', value => { value.bindingHash = '0'.repeat(64); }, 'ENVELOPE_BINDING_MISMATCH'],
  ];
  for (const [name, mutate, code] of mutations) {
    const changed = structuredClone(envelope);
    mutate(changed);
    assert.throws(() => decrypt(f, changed), { code }, name);
  }

  const changedCiphertext = structuredClone(envelope);
  changedCiphertext.ciphertext = flipBase64Url(changedCiphertext.ciphertext);
  assert.throws(() => decrypt(f, resign(changedCiphertext, f.alice)), { code: 'DECRYPTION_FAILED' });
  const changedTag = structuredClone(envelope);
  changedTag.authTag = flipBase64Url(changedTag.authTag);
  assert.throws(() => decrypt(f, resign(changedTag, f.alice)), { code: 'DECRYPTION_FAILED' });
  const changedWrap = structuredClone(envelope);
  changedWrap.wrappedKeys.find(wrap => wrap.deviceId === f.bob.deviceId).wrappedDek = flipBase64Url(changedWrap.wrappedKeys.find(wrap => wrap.deviceId === f.bob.deviceId).wrappedDek);
  assert.throws(() => decrypt(f, resign(changedWrap, f.alice)), { code: 'DEK_UNWRAP_FAILED' });
});

test('E2EE rejects wrong, unknown, and stale-generation recipient devices', () => {
  const f = fixture();
  const aliceOnly = encrypt(f, makeKey(f, f.roster, 1, [f.alice.deviceId]));
  assert.throws(() => decrypt(f, aliceOnly, f.bob), { code: 'DEVICE_NOT_KEY_RECIPIENT' });

  const outsider = generateDeviceKeyPair('device:outsider');
  assert.throws(() => decrypt(f, aliceOnly, outsider), { code: 'UNKNOWN_DEVICE' });
  assert.throws(() => decrypt(f, aliceOnly, f.alice, 2), { code: 'DEVICE_GENERATION_MISMATCH' });

  const wrongKeys = generateDeviceKeyPair(f.alice.deviceId);
  assert.throws(() => decrypt(f, aliceOnly, wrongKeys), { code: 'DEVICE_KEY_MISMATCH' });
});

test('E2EE rejects wrong security/roster epochs, scope, source, and vault policy', () => {
  const f = fixture();
  const envelope = encrypt(f);
  assert.throws(() => decrypt(f, envelope, f.bob, 1, f.roster, { expectedSecurityEpoch: 2 }), { code: 'SECURITY_EPOCH_MISMATCH' });
  assert.throws(() => decrypt(f, envelope, f.bob, 1, f.roster, { expectedRosterEpoch: 2 }), { code: 'ROSTER_EPOCH_MISMATCH' });
  assert.throws(() => decrypt(f, envelope, f.bob, 1, f.roster, { expectedScope: 'other' }), { code: 'SCOPE_MISMATCH' });
  assert.throws(() => decrypt(f, envelope, f.bob, 1, f.roster, { expectedSource: 'source:other' }), { code: 'SOURCE_MISMATCH' });
  const newerRoster = makeRoster(f, { rosterEpoch: 2 });
  assert.throws(() => decrypt(f, envelope, f.bob, 1, newerRoster), { code: 'ROSTER_EPOCH_MISMATCH' });
  assert.throws(() => decrypt(f, envelope, f.bob, 1, f.roster, { now: NOT_AFTER + 1 }), { code: 'ROSTER_EXPIRED' });
});

test('E2EE revocation rotates DEK/epochs, blocks new reads, and cannot recall old plaintext', () => {
  const f = fixture();
  const oldKey = makeKey(f);
  const oldEnvelope = encrypt(f, oldKey);
  const downloaded = decrypt(f, oldEnvelope, f.bob).payload.memory.content;
  assert.equal(downloaded, SECRET);

  const revokedRoster = makeRoster(f, {
    rosterEpoch: 2,
    revocationCounter: 1,
    devices: [
      { device: f.alice, deviceGeneration: 1, scope: SCOPE },
      { device: f.bob, deviceGeneration: 1, scope: SCOPE, status: 'revoked' },
    ],
  });
  const newKey = rotateScopeKey({
    previousKey: oldKey,
    roster: revokedRoster,
    rootPublicKey: f.root.rootPublicKey,
    securityEpoch: 2,
    reason: 'revocation',
  });
  assert.notEqual(newKey.keyId, oldKey.keyId);
  assert.deepEqual(newKey.wrappedKeys.map(wrap => wrap.deviceId), [f.alice.deviceId]);
  const newEnvelope = encrypt(f, newKey, f.alice, 1, revokedRoster, makeEvent(f.alice, 1, 2));
  assert.throws(() => decrypt(f, newEnvelope, f.bob, 1, revokedRoster), { code: 'DEVICE_NOT_ACTIVE' });
  assert.equal(decrypt(f, newEnvelope, f.alice, 1, revokedRoster).payload.memory.content, SECRET);

  // Historical ciphertext policy is explicit: the old signed roster still opens old
  // content, while already downloaded plaintext is outside every revocation API.
  assert.equal(decrypt(f, oldEnvelope, f.bob).payload.memory.content, downloaded);
  assert.equal(downloaded, SECRET);
  assert.throws(() => verifyDeviceRoster(f.roster, { rootPublicKey: f.root.rootPublicKey, minimumRevocationCounter: 1 }), { code: 'REVOCATION_ROLLBACK' });
  assert.throws(() => rotateScopeKey({ previousKey: oldKey, roster: f.roster, rootPublicKey: f.root.rootPublicKey, securityEpoch: 2, reason: 'revocation' }), { code: 'ROSTER_ROTATION_REQUIRED' });
});

test('E2EE demotion and mode downgrade require a new roster and exclude the downgraded device', async t => {
  for (const reason of ['demotion', 'mode-downgrade']) {
    await t.test(reason, () => {
      const f = fixture();
      const previousKey = makeKey(f);
      const roster = makeRoster(f, {
        rosterEpoch: 2,
        revocationCounter: 1,
        devices: [
          { device: f.alice, deviceGeneration: 1, scope: SCOPE },
          { device: f.bob, deviceGeneration: 1, scope: 'restricted' },
        ],
      });
      const nextKey = rotateScopeKey({ previousKey, roster, rootPublicKey: f.root.rootPublicKey, securityEpoch: 2, reason });
      assert.deepEqual(nextKey.wrappedKeys.map(wrap => wrap.deviceId), [f.alice.deviceId]);
      const envelope = encrypt(f, nextKey, f.alice, 1, roster, makeEvent(f.alice, 1, 2));
      assert.throws(() => decrypt(f, envelope, f.bob, 1, roster), { code: 'DEVICE_SCOPE_MISMATCH' });
      assert.equal(decrypt(f, envelope, f.alice, 1, roster).event.eventId, envelope.eventId);
    });
  }
});

test('E2EE device-generation promotion rotates keys and rejects the old generation', () => {
  const f = fixture();
  const previousKey = makeKey(f);
  const aliceV2 = generateDeviceKeyPair(f.alice.deviceId);
  const roster = makeRoster(f, {
    rosterEpoch: 2,
    devices: [
      { device: aliceV2, deviceGeneration: 2, scope: SCOPE },
      { device: f.bob, deviceGeneration: 1, scope: SCOPE },
    ],
  });
  const nextKey = rotateScopeKey({ previousKey, roster, rootPublicKey: f.root.rootPublicKey, securityEpoch: 2, reason: 'device-generation' });
  const envelope = encrypt(f, nextKey, aliceV2, 2, roster, makeEvent(aliceV2, 2, 2));
  assert.throws(() => decrypt(f, envelope, f.alice, 1, roster), { code: 'DEVICE_GENERATION_MISMATCH' });
  assert.equal(decrypt(f, envelope, aliceV2, 2, roster).event.eventId, envelope.eventId);
  assert.equal(decrypt(f, envelope, f.bob, 1, roster).event.eventId, envelope.eventId);
});

test('E2EE scheduled rotation always advances securityEpoch and never reuses a DEK', () => {
  const f = fixture();
  const first = makeKey(f);
  const second = rotateScopeKey({ previousKey: first, roster: f.roster, rootPublicKey: f.root.rootPublicKey, securityEpoch: 2, reason: 'scheduled' });
  assert.notEqual(first.keyId, second.keyId);
  assert.notDeepEqual(first.dek, second.dek);
  const envelope = encrypt(f, second, f.alice, 1, f.roster, makeEvent(f.alice, 1, 2));
  assert.equal(decrypt(f, envelope).securityEpoch, 2);
  assert.throws(() => decrypt(f, envelope, f.bob, 1, f.roster, { expectedSecurityEpoch: 1 }), { code: 'SECURITY_EPOCH_MISMATCH' });
  assert.throws(() => rotateScopeKey({ previousKey: first, roster: f.roster, rootPublicKey: f.root.rootPublicKey, securityEpoch: 1, reason: 'scheduled' }), { code: 'SECURITY_EPOCH_NOT_ADVANCED' });
});

test('E2EE replay guard rejects eventId and nonce replay, including after snapshot restore', () => {
  const f = fixture();
  const guard = createReplayGuard();
  const first = encrypt(f);
  decrypt(f, first, f.bob, 1, f.roster, { replayGuard: guard });
  assert.throws(() => decrypt(f, first, f.bob, 1, f.roster, { replayGuard: guard }), { code: 'REPLAYED_EVENT' });

  const snapshot = guard.snapshot();
  assert.deepEqual(snapshot.eventIds, [first.eventId]);
  assert.deepEqual(snapshot.nonces, [first.nonce]);
  const restored = createReplayGuard(snapshot);
  assert.throws(() => decrypt(f, first, f.bob, 1, f.roster, { replayGuard: restored }), { code: 'REPLAYED_EVENT' });
  assert.throws(() => restored.checkAndRecord({ eventId: 'event:different', nonce: first.nonce }), { code: 'REPLAYED_NONCE' });
  assert.equal(restored.hasEvent('event:different'), false, 'failed nonce replay must not partially record an event');

  const second = encrypt(f, makeKey(f), f.alice, 1, f.roster, makeEvent(f.alice, 1, 2));
  assert.notEqual(second.nonce, first.nonce);
  decrypt(f, second, f.bob, 1, f.roster, { replayGuard: restored });
  assert.equal(restored.hasEvent(second.eventId), true);
});
