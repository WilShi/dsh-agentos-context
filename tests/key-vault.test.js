import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  DEVICE_ROSTER_FILENAME,
  KEY_VAULT_FILENAME,
  KEY_VAULT_KDF,
  getOrCreateIdentity,
  readPublicDeviceRoster,
} from '../src/context/key-vault.ts';
import {
  decryptSyncEnvelope,
  encryptSyncEnvelope,
  generateDeviceKeyPair,
} from '../src/context/e2ee.ts';

const NOW = 1_800_000_000_000;
const NOT_AFTER = NOW + 10_000_000_000;
const SCOPE = 'local:synthetic-key-vault';
const SOURCE = 'source:synthetic-key-vault';
const PLAINTEXT = 'SYNTHETIC_ALREADY_DOWNLOADED_PLAINTEXT';

function harness(t) {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'agentos-key-vault-'));
  const directory = path.join(temporary, 'private');
  const resources = [];
  t.after(async () => {
    for (const resource of resources.reverse()) await resource.close();
    rmSync(temporary, { recursive: true, force: true });
  });
  return {
    directory,
    vaultPath: path.join(directory, KEY_VAULT_FILENAME),
    rosterPath: path.join(directory, DEVICE_ROSTER_FILENAME),
    track(result) {
      resources.push(result.vault);
      return result;
    },
    async create() {
      return this.track(await getOrCreateIdentity({
        directory, deviceId: 'device:alice', scope: SCOPE, now: NOW, notAfter: NOT_AFTER,
      }));
    },
    async open(recoverySecret) {
      return this.track(await getOrCreateIdentity({
        directory, deviceId: 'device:alice', recoverySecret, now: NOW,
      }));
    },
  };
}

function eventFor(identity, counter = 1) {
  return {
    eventId: 'event:synthetic-key-vault:' + counter,
    origin: {
      vaultId: identity.vaultId,
      deviceId: identity.device.deviceId,
      deviceGeneration: identity.deviceGeneration,
      sourceId: SOURCE,
    },
    payload: { memory: { content: PLAINTEXT, counter } },
  };
}

function seal(identity, scopeKey, roster, counter = 1) {
  return encryptSyncEnvelope({
    event: eventFor(identity, counter),
    scopeKey,
    device: identity.device,
    deviceGeneration: identity.deviceGeneration,
    roster,
    rootPublicKey: identity.root.rootPublicKey,
    now: NOW,
  });
}

function openEnvelope(envelope, identity, device, roster) {
  return decryptSyncEnvelope(envelope, {
    device,
    deviceGeneration: 1,
    roster,
    rootPublicKey: identity.root.rootPublicKey,
    now: NOW,
  });
}

function flipBase64Url(value) {
  const bytes = Buffer.from(value, 'base64url');
  bytes[0] ^= 1;
  return bytes.toString('base64url');
}

test('key vault first creation and secret reopen restore identical identity and DEKs without plaintext files', async t => {
  const h = harness(t);
  const created = await h.create();
  assert.equal(created.created, true);
  assert.equal(Buffer.from(created.recoverySecret, 'base64url').length, 32);
  assert.equal(Buffer.from(created.recoverySecret, 'base64url').toString('base64url'), created.recoverySecret);
  const firstKey = await created.vault.getScopeKey({ scope: SCOPE, source: SOURCE });
  const firstKeyAgain = await created.vault.getScopeKey({ scope: SCOPE, source: SOURCE });
  assert.deepEqual(firstKeyAgain.dek, firstKey.dek);
  assert.equal(firstKey.securityEpoch, 1);

  const privateBytes = readFileSync(h.vaultPath, 'utf8');
  const publicBytes = readFileSync(h.rosterPath, 'utf8');
  const allBytes = privateBytes + publicBytes;
  for (const secret of [
    created.recoverySecret,
    created.identity.root.rootPrivateKey,
    created.identity.device.signingPrivateKey,
    created.identity.device.encryptionPrivateKey,
    firstKey.dek.toString('base64url'),
    firstKey.dek.toString('hex'),
  ]) {
    assert.equal(allBytes.includes(secret), false, 'no recovery secret, private key, or DEK may be persisted');
  }
  assert.equal(statSync(h.vaultPath).mode & 0o777, 0o600);
  const envelope = JSON.parse(privateBytes);
  assert.equal(envelope.format, 'EncryptedKeyVault');
  assert.equal(envelope.schemaVersion, 1);
  assert.equal(envelope.encryption.algorithm, 'aes-256-gcm');
  assert.equal(Buffer.from(envelope.encryption.nonce, 'base64url').length, 12);
  assert.equal(Buffer.from(envelope.authTag, 'base64url').length, 16);
  assert.deepEqual(Object.fromEntries(Object.entries(envelope.kdf).filter(([key]) => key !== 'salt')), KEY_VAULT_KDF);
  assert.equal(Buffer.from(envelope.kdf.salt, 'base64url').length, 16);
  assert.equal(Object.hasOwn(envelope, 'root'), false);
  assert.equal(Object.hasOwn(envelope, 'device'), false);
  assert.equal(Object.hasOwn(envelope, 'scopeKeys'), false);

  const publicRoster = JSON.parse(publicBytes);
  assert.equal(publicRoster.format, 'DeviceRoster');
  assert.equal(publicRoster.vaultId, created.identity.vaultId);
  assert.equal(publicRoster.rosterEpoch, 1);
  assert.equal(publicRoster.revocationCounter, 0);
  assert.equal(publicRoster.devices[0].deviceId, 'device:alice');
  assert.equal(publicRoster.devices[0].deviceGeneration, 1);
  assert.equal(publicRoster.devices[0].scope, SCOPE);
  assert.equal(publicRoster.devices[0].notAfter, NOT_AFTER);
  assert.equal(publicRoster.devices[0].status, 'active');
  assert.equal(Object.hasOwn(publicRoster, 'recoverySecret'), false);
  const independentlyVerified = await readPublicDeviceRoster({
    directory: h.directory,
    rootPublicKey: created.identity.root.rootPublicKey,
    expectedVaultId: created.identity.vaultId,
    minimumRosterEpoch: 1,
    now: NOW,
  });
  assert.deepEqual(independentlyVerified, publicRoster);

  await created.vault.close();
  const reopened = await h.open(created.recoverySecret);
  assert.equal(reopened.created, false);
  assert.equal(reopened.recoverySecret, undefined);
  assert.deepEqual(reopened.identity, created.identity);
  const restored = await reopened.vault.getScopeKey({ scope: SCOPE, source: SOURCE });
  assert.deepEqual(restored.dek, firstKey.dek);
  assert.equal(restored.keyId, firstKey.keyId);
  assert.deepEqual(restored.wrappedKeys, firstKey.wrappedKeys);
});

test('key vault wrong, malformed, or missing recovery secret fails closed without changing committed files', async t => {
  const h = harness(t);
  const created = await h.create();
  await created.vault.getScopeKey({ scope: SCOPE, source: SOURCE });
  const beforeVault = readFileSync(h.vaultPath, 'utf8');
  const beforeRoster = readFileSync(h.rosterPath, 'utf8');
  await created.vault.close();

  await assert.rejects(h.open(randomBytes(32).toString('base64url')), { code: 'VAULT_AUTHENTICATION_FAILED' });
  await assert.rejects(h.open(undefined), { code: 'RECOVERY_SECRET_REQUIRED' });
  await assert.rejects(h.open('not-a-256-bit-secret'), { code: 'RECOVERY_SECRET_INVALID' });
  await assert.rejects(h.open(new Uint8Array(31)), { code: 'RECOVERY_SECRET_INVALID' });
  assert.equal(readFileSync(h.vaultPath, 'utf8'), beforeVault);
  assert.equal(readFileSync(h.rosterPath, 'utf8'), beforeRoster);

  const valid = await h.open(created.recoverySecret);
  assert.deepEqual(valid.identity, created.identity);
});

test('device add/revoke rotates signed rosters and DEKs, blocks new epoch reads, and cannot recall plaintext', async t => {
  const h = harness(t);
  const created = await h.create();
  const { vault, identity } = created;
  const initialKey = await vault.getScopeKey({ scope: SCOPE, source: SOURCE });
  const initialRoster = identity.roster;
  const bob = generateDeviceKeyPair('device:bob');

  const addedRoster = await vault.addDevice({
    device: bob,
    deviceGeneration: 1,
    scope: SCOPE,
    notAfter: NOT_AFTER,
  });
  assert.equal(addedRoster.rosterEpoch, 2);
  assert.equal(addedRoster.revocationCounter, 0);
  assert.equal(addedRoster.devices.find(entry => entry.deviceId === bob.deviceId).status, 'active');
  const sharedKey = await vault.getScopeKey({ scope: SCOPE, source: SOURCE });
  assert.equal(sharedKey.securityEpoch, 2);
  assert.notDeepEqual(sharedKey.dek, initialKey.dek);
  assert.deepEqual(sharedKey.wrappedKeys.map(wrapped => wrapped.deviceId).sort(), ['device:alice', 'device:bob']);

  const sharedEnvelope = seal(identity, sharedKey, addedRoster, 1);
  const downloaded = openEnvelope(sharedEnvelope, identity, bob, addedRoster).payload.memory.content;
  assert.equal(downloaded, PLAINTEXT);

  const revokedRoster = await vault.revokeDevice({ deviceId: bob.deviceId, notAfter: NOT_AFTER });
  assert.equal(revokedRoster.rosterEpoch, 3);
  assert.equal(revokedRoster.revocationCounter, 1);
  assert.equal(revokedRoster.devices.find(entry => entry.deviceId === bob.deviceId).status, 'revoked');
  assert.equal(revokedRoster.devices.every(entry => entry.rosterEpoch === 3 && entry.revocationCounter === 1 && entry.notAfter === NOT_AFTER), true);
  const rotated = await vault.getScopeKey({ scope: SCOPE, source: SOURCE });
  assert.equal(rotated.securityEpoch, 3);
  assert.equal(rotated.rosterEpoch, 3);
  assert.equal(rotated.revocationCounter, 1);
  assert.deepEqual(rotated.wrappedKeys.map(wrapped => wrapped.deviceId), ['device:alice']);
  assert.notDeepEqual(rotated.dek, sharedKey.dek);

  const newEnvelope = seal(identity, rotated, revokedRoster, 2);
  assert.throws(() => openEnvelope(newEnvelope, identity, bob, revokedRoster), { code: 'DEVICE_NOT_ACTIVE' });
  assert.equal(openEnvelope(newEnvelope, identity, identity.device, revokedRoster).payload.memory.content, PLAINTEXT);

  // Historical signed policy can still open historical ciphertext, and the copy
  // Bob already downloaded is outside every storage-layer revocation API.
  assert.equal(openEnvelope(sharedEnvelope, identity, bob, addedRoster).payload.memory.content, downloaded);
  assert.equal(downloaded, PLAINTEXT);
  assert.equal(initialRoster.rosterEpoch, 1);
  const historical = await vault.getScopeKey({ scope: SCOPE, source: SOURCE, securityEpoch: 1 });
  assert.deepEqual(historical.dek, initialKey.dek);

  await vault.close();
  const reopened = await h.open(created.recoverySecret);
  const persisted = await reopened.vault.getScopeKey({ scope: SCOPE, source: SOURCE });
  assert.deepEqual(persisted.dek, rotated.dek);
  const persistedHistorical = await reopened.vault.getScopeKey({ scope: SCOPE, source: SOURCE, securityEpoch: 1 });
  assert.deepEqual(persistedHistorical.dek, initialKey.dek);
});

test('scheduled epoch rotation persists a fresh DEK and rejected rotation leaves files unchanged', async t => {
  const h = harness(t);
  const created = await h.create();
  const first = await created.vault.getScopeKey({ scope: SCOPE, source: SOURCE });
  const second = await created.vault.rotateScopeKey({ previousKey: first, reason: 'scheduled' });
  assert.equal(second.securityEpoch, 2);
  assert.equal(second.rosterEpoch, first.rosterEpoch);
  assert.notEqual(second.keyId, first.keyId);
  assert.notDeepEqual(second.dek, first.dek);
  const beforeVault = readFileSync(h.vaultPath, 'utf8');
  const beforeRoster = readFileSync(h.rosterPath, 'utf8');
  await assert.rejects(created.vault.rotateScopeKey({ previousKey: second, securityEpoch: 2, reason: 'scheduled' }), { code: 'SECURITY_EPOCH_NOT_ADVANCED' });
  assert.equal(readFileSync(h.vaultPath, 'utf8'), beforeVault);
  assert.equal(readFileSync(h.rosterPath, 'utf8'), beforeRoster);

  await created.vault.close();
  const reopened = await h.open(created.recoverySecret);
  assert.deepEqual((await reopened.vault.getScopeKey({ scope: SCOPE, source: SOURCE })).dek, second.dek);
  assert.deepEqual((await reopened.vault.getScopeKey({ scope: SCOPE, source: SOURCE, securityEpoch: 1 })).dek, first.dek);
});

test('vault and public-roster tampering fail authentication and insecure vault permissions are rejected', async t => {
  const h = harness(t);
  const created = await h.create();
  await created.vault.getScopeKey({ scope: SCOPE, source: SOURCE });
  await created.vault.close();
  const original = readFileSync(h.vaultPath, 'utf8');

  for (const field of ['ciphertext', 'authTag']) {
    const changed = JSON.parse(original);
    changed[field] = flipBase64Url(changed[field]);
    writeFileSync(h.vaultPath, JSON.stringify(changed), { mode: 0o600 });
    await assert.rejects(h.open(created.recoverySecret), { code: 'VAULT_AUTHENTICATION_FAILED' }, field);
    writeFileSync(h.vaultPath, original, { mode: 0o600 });
  }
  const changedAad = JSON.parse(original);
  changedAad.revision++;
  writeFileSync(h.vaultPath, JSON.stringify(changedAad), { mode: 0o600 });
  await assert.rejects(h.open(created.recoverySecret), { code: 'VAULT_AUTHENTICATION_FAILED' });
  writeFileSync(h.vaultPath, original, { mode: 0o600 });

  const changedKdf = JSON.parse(original);
  changedKdf.kdf.N *= 2;
  writeFileSync(h.vaultPath, JSON.stringify(changedKdf), { mode: 0o600 });
  await assert.rejects(h.open(created.recoverySecret), { code: 'UNSUPPORTED_VAULT_KDF' });
  writeFileSync(h.vaultPath, original, { mode: 0o600 });

  chmodSync(h.vaultPath, 0o644);
  await assert.rejects(h.open(created.recoverySecret), { code: 'VAULT_FILE_PERMISSIONS' });
  chmodSync(h.vaultPath, 0o600);

  const originalRoster = readFileSync(h.rosterPath, 'utf8');
  const forgedRoster = JSON.parse(originalRoster);
  forgedRoster.devices[0].status = 'revoked';
  writeFileSync(h.rosterPath, JSON.stringify(forgedRoster));
  await assert.rejects(h.open(created.recoverySecret), { code: 'ROSTER_SIGNATURE_INVALID' });
  await assert.rejects(readPublicDeviceRoster({
    directory: h.directory, rootPublicKey: created.identity.root.rootPublicKey, now: NOW,
  }), { code: 'ROSTER_SIGNATURE_INVALID' });
  writeFileSync(h.rosterPath, originalRoster);
  const valid = await h.open(created.recoverySecret);
  assert.deepEqual(valid.identity, created.identity);
});

test('atomic recovery ignores abandoned temp files and republishes a roster interrupted after private commit', async t => {
  const h = harness(t);
  const created = await h.create();
  const initialKey = await created.vault.getScopeKey({ scope: SCOPE, source: SOURCE });
  const oldRoster = readFileSync(h.rosterPath, 'utf8');
  const bob = generateDeviceKeyPair('device:bob');
  await created.vault.addDevice({ device: bob, deviceGeneration: 1, scope: SCOPE, notAfter: NOT_AFTER });
  const newRoster = readFileSync(h.rosterPath, 'utf8');
  assert.notEqual(newRoster, oldRoster);

  // Reproduce the exact committed state between the vault rename and roster
  // rename: the encrypted payload contains both current and previous rosters.
  writeFileSync(h.rosterPath, oldRoster);
  writeFileSync(h.vaultPath + '.abandoned.tmp', 'not a committed vault');
  await created.vault.close();
  const recovered = await h.open(created.recoverySecret);
  assert.equal(recovered.vault.getRoster().rosterEpoch, 2);
  assert.equal(recovered.vault.getRoster().devices.some(entry => entry.deviceId === bob.deviceId), true);
  assert.equal(readFileSync(h.rosterPath, 'utf8'), newRoster);
  const currentKey = await recovered.vault.getScopeKey({ scope: SCOPE, source: SOURCE });
  assert.equal(currentKey.securityEpoch, 2);
  assert.deepEqual(currentKey.wrappedKeys.map(wrapped => wrapped.deviceId).sort(), ['device:alice', 'device:bob']);
  assert.deepEqual((await recovered.vault.getScopeKey({ scope: SCOPE, source: SOURCE, securityEpoch: 1 })).dek, initialKey.dek);
});
