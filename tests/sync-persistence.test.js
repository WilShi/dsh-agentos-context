import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalWriter } from '../src/context/local-writer.js';
import { openSqlite } from '../src/context/sqlite.js';
import {
  CONFLICT_RESOLUTION,
  applyRemoteBatch,
  createMutationEvent,
  createPersistentSyncState,
  createSyncState,
} from '../src/context/sync.js';

function mutation(deviceId = 'device:a', deviceCounter = 1, revision = 1, causes) {
  const sourceId = 'source:' + deviceId + ':' + deviceCounter;
  return createMutationEvent({
    origin: { vaultId: 'vault:persistent', deviceId, deviceGeneration: 3, sourceId },
    deviceCounter,
    ...(causes ? { causes } : {}),
    payload: {
      source: { id: sourceId, scopeId: 'local:persistent', content: 'source ' + deviceId, kind: 'manual', actorRole: 'human', complete: true, recordedAt: 1000, lineageId: null },
      memory: { id: 'memory:shared', scopeId: 'local:persistent', revision, sourceId, content: 'memory ' + deviceId, lifecycle: 'active', recordedAt: 1000 },
      mentions: [],
      entities: [{ id: 'entity:a', scopeId: 'local:persistent', revision: 1, name: 'Alpha', type: 'Person', aliases: ['Alpha', 'A'] }],
      relations: [],
      redirects: [],
      aliases: [
        { entityId: 'entity:a', type: 'Person', aliasKey: 'alpha', label: 'Alpha' },
        { entityId: 'entity:a', type: 'Person', aliasKey: 'a', label: 'A' },
      ],
    },
  });
}

function harness(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-sync-persistence-'));
  const dbPath = path.join(dir, 'synthetic-sync.db');
  const resources = [];
  t.after(async () => {
    for (const resource of resources.reverse()) {
      try { await resource.writer.close(); } catch {}
      try { resource.db.close(); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dbPath,
    open(incarnationId = 'incarnation:a', now = () => 1000) {
      const db = openSqlite(dbPath);
      db.exec(`CREATE TABLE IF NOT EXISTS test_remote_writes(
        event_id TEXT PRIMARY KEY,
        event_json TEXT NOT NULL,
        aliases_json TEXT NOT NULL
      ) STRICT;`);
      const state = createPersistentSyncState({ database: db });
      const writer = createLocalWriter({
        database: db,
        commands: {},
        allowedHandlerTypes: ['sync.applyRemoteBatch'],
        writerId: 'writer:' + incarnationId,
        incarnationId,
        now,
        leaseMs: 50,
      });
      const resource = {
        db, state, writer, calls: [], mode: 'applied',
        replay(input) {
          resource.calls.push(input.event.eventId);
          db.run('INSERT INTO test_remote_writes(event_id,event_json,aliases_json) VALUES (?,?,?)',
            input.event.eventId, JSON.stringify(input.event), JSON.stringify(input.event.payload.aliases));
          if (resource.mode === 'crash') throw Object.assign(new Error('synthetic process crash'), { code: 'SYNTHETIC_CRASH' });
          if (resource.mode === 'timeout') throw Object.assign(new Error('synthetic unknown timeout'), { code: 'ETIMEDOUT' });
          if (resource.mode === 'unknown') return { status: 'unknown' };
          if (resource.mode === 'new-identity') return { ok: true, memory: { ...input.event.payload.memory, id: 'memory:replacement' } };
          return { ok: true, status: 'applied', eventId: input.event.eventId, memory: input.event.payload.memory };
        },
        apply(events, extra = {}) {
          return applyRemoteBatch({
            events,
            trustedLocal: true,
            localWriter: writer,
            syncState: state,
            applyRemoteMutation: resource.replay,
            ...extra,
          });
        },
      };
      resources.push(resource);
      return resource;
    },
  };
}

test('P1-119 persistent batch shares one LocalWriter commit for causal writes, state, audit and cursor', async t => {
  const f = harness(t);
  const r = f.open();
  const parent = mutation('device:a', 1, 1);
  const child = mutation('device:a', 2, 2, [parent.eventId]);
  const result = await r.apply([child, parent], { inboxCursor: { offset: 2 }, now: () => 2000 });

  assert.equal(result.status, 'applied');
  assert.deepEqual(r.calls, [parent.eventId, child.eventId]);
  assert.equal(r.writer.getCommitGeneration(), 1);
  assert.equal(r.db.all('SELECT * FROM test_remote_writes').length, 2);
  assert.equal(r.state.snapshot().events.length, 2);
  assert.equal(r.state.snapshot().auditLog.length, 2);
  assert.deepEqual(r.state.getInboxCursor(), { offset: 2 });
  const commands = r.db.all("SELECT * FROM ctx_writer_commands WHERE kind='sync.applyRemoteBatch'");
  assert.equal(commands.length, 1);
  assert.equal(commands[0].status, 'committed');
  const payload = JSON.parse(commands[0].payload_json);
  assert.equal(payload.events.length, 2);
  assert.deepEqual(payload.events[0].payload.aliases, parent.payload.aliases);
});

test('P1-119 restart preserves dedup, origin counters, conflicts, canonical aliases and inbox cursor', async t => {
  const f = harness(t);
  const a = mutation('device:a', 1, 9);
  const b = mutation('device:b', 1, 9);
  const first = f.open('incarnation:first');
  await first.apply([a], { inboxCursor: 'inbox:1' });
  const conflict = await first.apply([b], { inboxCursor: 'inbox:2' });
  assert.equal(conflict.status, 'applied_with_conflicts');
  const winner = conflict.conflicts[0].winnerEventId;
  await first.writer.close();
  first.db.close();

  const restarted = f.open('incarnation:restarted');
  const snapshot = restarted.state.snapshot();
  assert.equal(snapshot.events.length, 2);
  assert.equal(snapshot.auditLog.length, 2);
  assert.equal(snapshot.inboxCursor, 'inbox:2');
  assert.equal(snapshot.conflictDecisions[0].winnerEventId, winner);
  assert.equal(snapshot.conflictDecisions[0].resolution, CONFLICT_RESOLUTION);
  assert.deepEqual(snapshot.events.map(row => row.deviceCounter), [1, 1]);
  assert.deepEqual(restarted.state.getEvent(a.eventId).event.payload, a.payload);
  assert.deepEqual(restarted.state.getEvent(a.eventId).event.payload.aliases, a.payload.aliases);

  const replay = await restarted.apply([a, b], { inboxCursor: 'inbox:2' });
  assert.equal(replay.status, 'duplicate');
  assert.equal(replay.duplicateCount, 2);
  assert.equal(restarted.calls.length, 0, 'restart dedup must not replay domain writes');
  assert.equal(restarted.db.all('SELECT * FROM test_remote_writes').length, 2);
  assert.equal(restarted.state.getInboxCursor(), 'inbox:2');
  const changed = createMutationEvent({
    origin: a.origin,
    deviceCounter: a.deviceCounter,
    causes: a.causes,
    payload: { ...a.payload, memory: { ...a.payload.memory, content: 'non-idempotent persisted replay' } },
  });
  assert.equal(changed.eventId, a.eventId);
  await assert.rejects(restarted.apply([changed], { inboxCursor: 'inbox:forbidden' }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(restarted.calls.length, 0);
  assert.equal(restarted.state.getInboxCursor(), 'inbox:2');
});

test('P1-119 persistent acknowledgement mismatch preserves contract error and rolls back', async t => {
  const f = harness(t);
  const r = f.open();
  r.mode = 'new-identity';
  const event = mutation('device:acknowledgement', 4, 4);
  await assert.rejects(r.apply([event], { inboxCursor: 'inbox:invalid' }), { code: 'NON_IDEMPOTENT_REPLAY' });
  assert.equal(r.db.all('SELECT * FROM test_remote_writes').length, 0);
  assert.equal(r.state.snapshot().events.length, 0);
  assert.equal(r.state.snapshot().inbox.length, 0);
  assert.equal(r.state.snapshot().auditLog.length, 0);
  assert.equal(r.state.getInboxCursor(), null);
});

test('P1-119 synthetic crash rolls back domain and sync state then replays after restart', async t => {
  const f = harness(t);
  const event = mutation('device:crash', 7, 7);
  const crashed = f.open('incarnation:crashed');
  crashed.mode = 'crash';
  await assert.rejects(crashed.apply([event], { inboxCursor: 'inbox:8' }), { code: 'STORE_FAILURE' });
  assert.equal(crashed.db.all('SELECT * FROM test_remote_writes').length, 0);
  assert.equal(crashed.state.snapshot().events.length, 0);
  assert.equal(crashed.state.snapshot().inbox.length, 0);
  assert.equal(crashed.state.snapshot().auditLog.length, 0);
  assert.equal(crashed.state.getInboxCursor(), null);
  await crashed.writer.close();
  crashed.db.close();

  const recovered = f.open('incarnation:recovered');
  const result = await recovered.apply([event], { inboxCursor: 'inbox:8' });
  assert.equal(result.status, 'applied');
  assert.equal(recovered.calls.length, 1);
  assert.equal(recovered.state.getInboxCursor(), 'inbox:8');
  assert.deepEqual(recovered.state.getEvent(event.eventId).event.payload, event.payload);
});

test('P1-119 deferred canonical event survives restart and replays when its cause arrives', async t => {
  const f = harness(t);
  const parent = mutation('device:parent', 1, 1);
  const child = mutation('device:child', 1, 2, [parent.eventId]);
  const first = f.open('incarnation:deferred');
  first.state.setInboxCursor('inbox:before');
  const deferred = await first.apply([child], { inboxCursor: 'inbox:blocked' });
  assert.equal(deferred.status, 'deferred');
  assert.equal(first.calls.length, 0);
  assert.equal(first.state.snapshot().inbox[0].status, 'deferred');
  assert.equal(first.state.getInboxCursor(), 'inbox:before');
  await first.writer.close();
  first.db.close();

  const restarted = f.open('incarnation:causal-recovery');
  const pending = restarted.state.listPendingEvents();
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0], child);
  assert.deepEqual(pending[0].payload.aliases, child.payload.aliases);
  const recovered = await restarted.apply([parent, ...pending], { inboxCursor: 'inbox:ready' });
  assert.equal(recovered.status, 'applied');
  assert.deepEqual(restarted.calls, [parent.eventId, child.eventId]);
  assert.equal(restarted.state.getInboxCursor(), 'inbox:ready');
  assert.equal(restarted.state.listPendingEvents().length, 0);
});

for (const mode of ['unknown', 'timeout']) {
  test('P1-119 unknown persists reconciliation and never retries or advances cursor after restart: ' + mode, async t => {
    const f = harness(t);
    const event = mutation('device:unknown', 3, 3);
    const first = f.open('incarnation:unknown');
    first.state.setInboxCursor('inbox:old');
    first.mode = mode;
    const outcome = await first.apply([event], { inboxCursor: 'inbox:new' });
    assert.equal(outcome.status, 'reconcile_required');
    assert.equal(outcome.results[0].retryable, false);
    assert.equal(first.calls.length, 1);
    assert.equal(first.state.snapshot().events.length, 0);
    assert.equal(first.state.snapshot().reconciliations.length, 1);
    assert.deepEqual(first.state.snapshot().reconciliations[0].event.payload, event.payload);
    assert.equal(first.state.getInboxCursor(), 'inbox:old');
    await first.writer.close();
    first.db.close();

    const restarted = f.open('incarnation:after-unknown');
    restarted.mode = 'applied';
    const pending = await restarted.apply([event], { inboxCursor: 'inbox:new' });
    assert.equal(pending.status, 'reconcile_required');
    assert.equal(restarted.calls.length, 0, 'pending reconciliation is not a retry request');
    assert.equal(restarted.db.all('SELECT * FROM test_remote_writes').length, 1);
    assert.equal(restarted.state.snapshot().reconciliations.length, 1);
    assert.equal(restarted.state.getInboxCursor(), 'inbox:old');
  });
}

test('P1-119 stale writer incarnation cannot write domain rows or persistent sync metadata', async t => {
  const f = harness(t);
  const clock = { value: 100 };
  const now = () => clock.value;
  const old = f.open('incarnation:old', now);
  old.writer.recover();
  clock.value = 500;
  const current = f.open('incarnation:current', now);
  const currentEvent = mutation('device:current', 1, 1);
  await current.apply([currentEvent]);
  const staleEvent = mutation('device:stale', 1, 1);
  await assert.rejects(old.apply([staleEvent], { inboxCursor: 'inbox:stale' }), { code: 'STALE_WRITER' });
  assert.equal(old.calls.length, 0);
  assert.equal(current.state.getEvent(staleEvent.eventId), undefined);
  assert.equal(current.state.getInboxEvent(staleEvent.eventId), undefined);
  assert.equal(current.db.all('SELECT * FROM test_remote_writes').length, 1);
  assert.equal(current.db.all('SELECT * FROM ctx_sync_audit WHERE event_id=?', staleEvent.eventId).length, 0);
});

test('P1-119 LocalWriter rejects an unapproved external handler before any write', t => {
  const f = harness(t);
  const r = f.open();
  let called = false;
  assert.throws(() => r.writer.start({
    command: { type: 'sync.unapprovedExternalHandler', payload: {} },
    handler: () => {
      called = true;
      r.state.setInboxCursor('inbox:forbidden');
      return { ok: true };
    },
    syncOnly: false,
    async: false,
  }), { code: 'COMMAND_NOT_REGISTERED' });
  assert.equal(called, false);
  assert.equal(r.state.getInboxCursor(), null);
  assert.equal(r.state.snapshot().events.length, 0);
  assert.equal(r.db.all('SELECT * FROM test_remote_writes').length, 0);
  assert.equal(r.db.all('SELECT * FROM ctx_writer_commands').length, 0);
});

test('P1-119 persistent state keeps bare remote authentication and trustedLocal boundary', async t => {
  const f = harness(t);
  const r = f.open();
  const event = mutation();
  await assert.rejects(applyRemoteBatch({
    events: [event], localWriter: r.writer, syncState: r.state, applyRemoteMutation: r.replay,
  }), { code: 'UNAUTHENTICATED_REMOTE_EVENT' });
  assert.equal(r.calls.length, 0);
  assert.equal(r.state.snapshot().events.length, 0);
  const local = await r.apply([event]);
  assert.equal(local.status, 'applied');
  const factoryState = createSyncState({ database: r.db });
  assert.equal(factoryState.persistent, true);
  assert.equal(factoryState.getEvent(event.eventId).eventId, event.eventId);
});
