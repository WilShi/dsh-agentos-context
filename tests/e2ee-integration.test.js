import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalWriter } from '../src/context/local-writer.js';
import { openSqlite } from '../src/context/sqlite.js';
import {
  applyRemoteBatch,
  createMutationEvent,
  createPersistentSyncState,
  createSyncEnvelope,
  createSyncState,
} from '../src/context/sync.js';
import {
  createDeviceRoster,
  createScopeKey,
  generateDeviceKeyPair,
  generateRootKeyPair,
  getRelayMetadata,
  rotateScopeKey,
} from '../src/context/e2ee.ts';

const VAULT = 'vault:synthetic-sync-e2ee';
const SCOPE = 'local:synthetic-sync-e2ee';
const SOURCE = 'source:synthetic-sync-e2ee';
const SECRET = 'SYNTHETIC_SYNC_PLAINTEXT_ONLY';
const NOT_AFTER = 4_000_000_000_000;

function cryptoFixture() {
  const root = generateRootKeyPair();
  const alice = generateDeviceKeyPair('device:alice');
  const bob = generateDeviceKeyPair('device:bob');
  const base = { root, alice, bob };
  const roster = rosterFor(base);
  return { ...base, roster, scopeKey: keyFor(base, roster) };
}

function rosterFor(f, options = {}) {
  return createDeviceRoster({
    root: f.root,
    vaultId: VAULT,
    rosterEpoch: options.rosterEpoch ?? 1,
    revocationCounter: options.revocationCounter ?? 0,
    notAfter: NOT_AFTER,
    devices: options.devices ?? [
      { device: f.alice, deviceGeneration: 1, scope: SCOPE },
      { device: f.bob, deviceGeneration: 1, scope: SCOPE },
    ],
  });
}

function keyFor(f, roster, securityEpoch = 1) {
  return createScopeKey({ roster, rootPublicKey: f.root.rootPublicKey, scope: SCOPE, source: SOURCE, securityEpoch });
}

function eventFor(f, counter = 1) {
  return createMutationEvent({
    origin: { vaultId: VAULT, deviceId: f.alice.deviceId, deviceGeneration: 1, sourceId: SOURCE },
    deviceCounter: counter,
    payload: {
      source: { id: SOURCE, scopeId: SCOPE, content: 'synthetic source ' + counter, kind: 'manual', actorRole: 'human', complete: true, recordedAt: 1000, lineageId: null },
      memory: { id: 'memory:' + counter, scopeId: SCOPE, revision: 1, sourceId: SOURCE, content: SECRET, lifecycle: 'active', recordedAt: 1000 },
      mentions: [], entities: [], relations: [], redirects: [], aliases: [],
    },
  });
}

function seal(f, event, scopeKey = f.scopeKey, roster = f.roster) {
  return createSyncEnvelope({
    event,
    encryption: 'aes-256-gcm',
    e2ee: {
      scopeKey,
      device: f.alice,
      deviceGeneration: 1,
      roster,
      rootPublicKey: f.root.rootPublicKey,
    },
  });
}

function receiver(f, device = f.bob, roster = f.roster, extra = {}) {
  return {
    device,
    deviceGeneration: 1,
    roster,
    rootPublicKey: f.root.rootPublicKey,
    ...extra,
  };
}

function memoryHarness() {
  const state = createSyncState();
  const calls = [];
  const writer = { execute(command, work) { return work(); } };
  return {
    state,
    calls,
    writer,
    apply(events, extra = {}) {
      return applyRemoteBatch({
        events,
        writer,
        syncState: state,
        applyRemoteMutation(input) {
          calls.push(input.event.eventId);
          return { ok: true, status: 'applied', eventId: input.event.eventId, memory: input.event.payload.memory };
        },
        ...extra,
      });
    },
  };
}

function persistentHarness(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-e2ee-sync-integration-'));
  const dbPath = path.join(dir, 'synthetic-e2ee-sync.db');
  const resources = [];
  t.after(async () => {
    for (const resource of resources.reverse()) {
      try { await resource.writer.close(); } catch {}
      try { resource.db.close(); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    open(incarnationId, e2ee) {
      const db = openSqlite(dbPath);
      db.exec('CREATE TABLE IF NOT EXISTS test_e2ee_writes(event_id TEXT PRIMARY KEY,event_json TEXT NOT NULL) STRICT;');
      const state = createPersistentSyncState({ database: db });
      const writer = createLocalWriter({
        database: db,
        commands: {},
        allowedHandlerTypes: ['sync.applyRemoteBatch'],
        writerId: 'writer:' + incarnationId,
        incarnationId,
        now: () => 1000,
        leaseMs: 50,
      });
      const resource = {
        db, state, writer, calls: [], mode: 'applied',
        replay(input) {
          resource.calls.push(input.event.eventId);
          db.run('INSERT INTO test_e2ee_writes(event_id,event_json) VALUES (?,?)', input.event.eventId, JSON.stringify(input.event));
          if (resource.mode === 'crash') throw new Error('synthetic commit rollback');
          return { ok: true, status: 'applied', eventId: input.event.eventId, memory: input.event.payload.memory };
        },
        apply(events, extra = {}) {
          return applyRemoteBatch({
            events,
            localWriter: writer,
            syncState: state,
            applyRemoteMutation: resource.replay,
            e2ee,
            ...extra,
          });
        },
      };
      resources.push(resource);
      return resource;
    },
  };
}

test('E2EE sync roundtrip authenticates a remote encrypted envelope and keeps relay metadata limited', async () => {
  const f = cryptoFixture();
  const event = eventFor(f);
  const envelope = seal(f, event);
  assert.equal(envelope.security.encryption, 'aes-256-gcm');
  assert.equal(envelope.security.signature, 'ed25519');
  assert.equal(envelope.payload, undefined);
  assert.ok(envelope.ciphertext.length > 0);
  assert.ok(envelope.signature.length > 0);
  assert.ok(!JSON.stringify(envelope).includes(SECRET));
  const relay = getRelayMetadata(envelope);
  assert.equal(relay.ciphertext, undefined);
  assert.equal(relay.payload, undefined);
  assert.equal(relay.originRevision, undefined);
  assert.equal(relay.causes, undefined);
  assert.equal(relay.eventId, event.eventId);

  const h = memoryHarness();
  const result = await h.apply([envelope], { e2ee: receiver(f), inboxCursor: 'inbox:encrypted:1' });
  assert.equal(result.status, 'applied');
  assert.deepEqual(h.calls, [event.eventId]);
  assert.deepEqual(h.state.getEvent(event.eventId).event, event);
  assert.equal(h.state.getNonce(envelope.nonce).eventId, event.eventId);

  const bare = memoryHarness();
  await assert.rejects(bare.apply([eventFor(f, 2)]), { code: 'UNAUTHENTICATED_REMOTE_EVENT' });
  assert.equal(bare.calls.length, 0);
  const trusted = await bare.apply([eventFor(f, 2)], { trustedLocal: true });
  assert.equal(trusted.status, 'applied');
});

test('E2EE sync rejects revocation, wrong epoch/device and tampering before any write', async () => {
  const f = cryptoFixture();
  const revokedRoster = rosterFor(f, {
    rosterEpoch: 2,
    revocationCounter: 1,
    devices: [
      { device: f.alice, deviceGeneration: 1, scope: SCOPE },
      { device: f.bob, deviceGeneration: 1, scope: SCOPE, status: 'revoked' },
    ],
  });
  const rotated = rotateScopeKey({ previousKey: f.scopeKey, roster: revokedRoster, rootPublicKey: f.root.rootPublicKey, securityEpoch: 2, reason: 'revocation' });
  const envelope = seal(f, eventFor(f), rotated, revokedRoster);

  const revoked = memoryHarness();
  await assert.rejects(revoked.apply([envelope], { e2ee: receiver(f, f.bob, revokedRoster) }), { code: 'DEVICE_NOT_ACTIVE' });
  assert.equal(revoked.calls.length, 0);
  assert.equal(revoked.state.snapshot().events.length, 0);

  const wrongEpoch = memoryHarness();
  await assert.rejects(wrongEpoch.apply([envelope], { e2ee: receiver(f, f.alice, revokedRoster, { expectedSecurityEpoch: 1 }) }), { code: 'SECURITY_EPOCH_MISMATCH' });
  assert.equal(wrongEpoch.calls.length, 0);

  const outsider = generateDeviceKeyPair('device:outsider');
  const wrongDevice = memoryHarness();
  await assert.rejects(wrongDevice.apply([envelope], { e2ee: receiver(f, outsider, revokedRoster) }), { code: 'UNKNOWN_DEVICE' });
  assert.equal(wrongDevice.calls.length, 0);

  const tampered = structuredClone(envelope);
  const bytes = Buffer.from(tampered.ciphertext, 'base64url');
  bytes[0] ^= 1;
  tampered.ciphertext = bytes.toString('base64url');
  const tamperHarness = memoryHarness();
  await assert.rejects(tamperHarness.apply([tampered], { e2ee: receiver(f, f.alice, revokedRoster) }), { code: 'INVALID_SIGNATURE' });
  assert.equal(tamperHarness.calls.length, 0);
  assert.equal(tamperHarness.state.getInboxCursor(), null);
});

test('E2EE persistent eventId/nonce dedup survives restart without replaying domain writes', async t => {
  const f = cryptoFixture();
  const envelope = seal(f, eventFor(f));
  const h = persistentHarness(t);
  const first = h.open('incarnation:first', receiver(f));
  const applied = await first.apply([envelope], { inboxCursor: 'inbox:e2ee:1' });
  assert.equal(applied.status, 'applied');
  assert.equal(first.state.getNonce(envelope.nonce).eventId, envelope.eventId);
  assert.equal(first.state.snapshot().replays.length, 1);
  await first.writer.close();
  first.db.close();

  const restarted = h.open('incarnation:restarted', receiver(f));
  const replay = await restarted.apply([envelope], { inboxCursor: 'inbox:e2ee:2' });
  assert.equal(replay.status, 'duplicate');
  assert.equal(replay.duplicateCount, 1);
  assert.equal(restarted.calls.length, 0);
  assert.equal(restarted.db.all('SELECT * FROM test_e2ee_writes').length, 1);
  assert.equal(restarted.state.snapshot().replays.length, 1);
  assert.equal(restarted.state.getNonce(envelope.nonce).eventId, envelope.eventId);
  assert.equal(restarted.state.getInboxCursor(), 'inbox:e2ee:2', 'a committed duplicate may advance only the cursor, never domain writes');
});

test('E2EE replay reservation rolls back with writer failure and can retry after restart', async t => {
  const f = cryptoFixture();
  const envelope = seal(f, eventFor(f));
  const h = persistentHarness(t);
  const crashed = h.open('incarnation:crashed', receiver(f));
  crashed.mode = 'crash';
  await assert.rejects(crashed.apply([envelope], { inboxCursor: 'inbox:forbidden' }), { code: 'STORE_FAILURE' });
  assert.equal(crashed.db.all('SELECT * FROM test_e2ee_writes').length, 0);
  assert.equal(crashed.state.snapshot().events.length, 0);
  assert.equal(crashed.state.snapshot().inbox.length, 0);
  assert.equal(crashed.state.snapshot().replays.length, 0);
  assert.equal(crashed.state.getNonce(envelope.nonce), undefined);
  assert.equal(crashed.state.getInboxCursor(), null);
  await crashed.writer.close();
  crashed.db.close();

  const recovered = h.open('incarnation:recovered', receiver(f));
  const result = await recovered.apply([envelope], { inboxCursor: 'inbox:committed' });
  assert.equal(result.status, 'applied');
  assert.equal(recovered.calls.length, 1);
  assert.equal(recovered.state.snapshot().replays.length, 1);
  assert.equal(recovered.state.getInboxCursor(), 'inbox:committed');
});

test('E2EE persistent replay table rejects one nonce for a different event atomically', () => {
  const state = createPersistentSyncState({ database: openSqlite(':memory:') });
  const nonce = Buffer.alloc(12, 7).toString('base64url');
  state.database.transaction(() => {
    state.recordReplay({ eventId: 'event:a', nonce, idempotencyHash: 'hash:a' });
    assert.throws(() => state.recordReplay({ eventId: 'event:b', nonce, idempotencyHash: 'hash:b' }), { code: 'NONCE_REUSE' });
    assert.throws(() => state.recordReplay({ eventId: 'event:a', nonce: Buffer.alloc(12, 8).toString('base64url'), idempotencyHash: 'hash:a' }), { code: 'REPLAY_NONCE_MISMATCH' });
  });
  assert.equal(state.getNonce(nonce).eventId, 'event:a');
  state.database.close();
});
