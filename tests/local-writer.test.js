import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLocalWriter } from '../src/context/local-writer.js';
import { openSqlite } from '../src/context/sqlite.js';
import { createContextStore } from '../src/context/store.js';
import { createContextService } from '../src/context/service.js';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function harness(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-local-writer-'));
  const dbPath = path.join(dir, 'synthetic-context.db');
  const resources = [];
  t.after(async () => {
    for (const resource of resources.reverse()) {
      await resource.writer.close();
      resource.db.close();
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, dbPath,
    make({ writerId = 'writer:test', incarnationId = 'incarnation:test', now = Date.now, leaseMs = 50 } = {}) {
      const db = openSqlite(dbPath);
      db.exec('CREATE TABLE IF NOT EXISTS test_records(id TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS backup_points(id TEXT PRIMARY KEY,commit_generation INTEGER NOT NULL);');
      const calls = [];
      const controls = {};
      const commands = {
        'test.write': ({ payload, context }) => {
          calls.push('write:' + payload.id);
          db.run('INSERT INTO test_records(id,value) VALUES (?,?)', payload.id, payload.value ?? payload.id);
          return { id: payload.id, epoch: context.epoch };
        },
        'test.async': {
          prepare: async input => controls.prepare ? controls.prepare(input) : input.payload,
          commit: input => {
            calls.push('commit:' + input.payload.id);
            if (controls.commit) return controls.commit(input);
            db.run('INSERT INTO test_records(id,value) VALUES (?,?)', input.payload.id, input.payload.value ?? input.payload.id);
            return input.prepared;
          },
        },
        'backup.create': {
          prepare: async input => controls.backupPrepare ? controls.backupPrepare(input) : { commitGeneration: input.context.generation },
          commit: input => {
            const point = { id: input.payload.id, commitGeneration: input.prepared.commitGeneration };
            db.run('INSERT INTO backup_points(id,commit_generation) VALUES (?,?)', point.id, point.commitGeneration);
            calls.push('backup:' + point.id);
            return point;
          },
        },
      };
      const writer = createLocalWriter({ database: db, commands, writerId, incarnationId, now, leaseMs });
      const resource = { db, writer, calls, controls };
      resources.push(resource);
      return resource;
    },
  };
}

test('LocalWriter rejects arbitrary command handlers outside the closed registry', t => {
  const f = harness(t);
  const w = f.make();
  assert.throws(() => w.writer.start({ command: { type: 'test.write', payload: { id: 'forbidden' } }, handler: () => ({ id: 'forbidden' }) }), { code: 'COMMAND_NOT_REGISTERED' });
  assert.equal(w.db.all('SELECT * FROM test_records').length, 0);
});

test('LocalWriter serializes writes and replays a committed commandId without duplicate effects', t => {
  const f = harness(t);
  const w = f.make();
  const command = { commandId: 'command:idempotent', type: 'test.write', payload: { id: 'one', value: 'committed' } };
  const first = w.writer.dispatchSync(command);
  const generation = w.writer.getCommitGeneration();
  const receipt = w.writer.commandReceipt(command.commandId);
  const replay = w.writer.dispatchSync(command);
  assert.deepEqual(replay, first);
  assert.deepEqual(w.writer.commandReceipt(command.commandId), receipt);
  assert.equal(w.writer.getCommitGeneration(), generation);
  assert.equal(w.calls.filter(call => call === 'write:one').length, 1);
  assert.equal(w.db.all('SELECT * FROM test_records').length, 1);
  assert.equal(w.writer.listOutbox().length, 1);
  assert.equal(w.writer.listOutbox()[0].eventId, receipt.eventId);
  assert.throws(() => w.writer.dispatchSync({ ...command, payload: { id: 'different' } }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(w.db.all('SELECT * FROM test_records').length, 1);
});

test('LocalWriter FIFO drains current and queued commands before close', async t => {
  const f = harness(t);
  const w = f.make();
  const gate = deferred(), started = deferred();
  w.controls.prepare = async ({ payload }) => {
    w.calls.push('prepare:' + payload.id);
    started.resolve();
    await gate.promise;
    return payload;
  };
  const first = w.writer.executeAsync({ commandId: 'command:async', type: 'test.async', payload: { id: 'first' } });
  await started.promise;
  const second = w.writer.dispatch({ commandId: 'command:second', type: 'test.write', payload: { id: 'second' } });
  const third = w.writer.dispatch({ commandId: 'command:third', type: 'test.write', payload: { id: 'third' } });
  const closing = w.writer.close();
  assert.throws(() => w.writer.dispatch({ type: 'test.write', payload: { id: 'rejected' } }), { code: 'WRITER_CLOSED' });
  gate.resolve();
  await Promise.all([first, second, third]);
  await closing;
  assert.deepEqual(w.calls, ['prepare:first', 'commit:first', 'write:second', 'write:third']);
  assert.equal(w.db.all('SELECT * FROM test_records').length, 3, 'DB must remain open until the drained close promise');
  assert.equal(w.writer.status().lease.active, false);
});

test('expired incarnation recovery fences an old writer before its delayed commit', async t => {
  const f = harness(t);
  const clock = { value: 100 };
  const now = () => clock.value;
  const old = f.make({ writerId: 'writer:old', incarnationId: 'incarnation:old', now, leaseMs: 50 });
  const current = f.make({ writerId: 'writer:new', incarnationId: 'incarnation:new', now, leaseMs: 50 });
  const gate = deferred(), started = deferred();
  let delayedCommitRan = false;
  old.controls.prepare = async () => { started.resolve(); await gate.promise; return { delayed: true }; };
  old.controls.commit = () => { delayedCommitRan = true; return { shouldNotCommit: true }; };
  const delayed = old.writer.executeAsync({ commandId: 'command:crashed', type: 'test.async', payload: { id: 'old' } });
  await started.promise;
  clock.value = 500;
  const recovered = current.writer.dispatchSync({ type: 'test.write', payload: { id: 'new' } });
  assert.ok(recovered.epoch > 1);
  gate.resolve();
  await assert.rejects(delayed, { code: 'STALE_WRITER' });
  assert.equal(delayedCommitRan, false);
  assert.throws(() => old.writer.dispatchSync({ type: 'test.write', payload: { id: 'revived' } }), { code: 'STALE_WRITER' });
  const raw = new DatabaseSync(f.dbPath, { readOnly: true });
  const abandoned = raw.prepare("SELECT status FROM ctx_writer_commands WHERE command_id='command:crashed'").get().status;
  raw.close();
  assert.equal(abandoned, 'abandoned');
  assert.deepEqual(current.db.all('SELECT id FROM test_records ORDER BY id').map(row => row.id), ['new']);
});

test('derived outbox effects retry the same event after a handler crash', async t => {
  const f = harness(t);
  const w = f.make();
  w.writer.dispatchSync({ type: 'test.write', payload: { id: 'derived' } });
  const event = w.writer.listOutbox({ status: 'pending' })[0];
  const seen = [];
  await assert.rejects(w.writer.replayDerivedEffects(async row => {
    seen.push(row.eventId);
    throw new Error('synthetic derived-effect crash');
  }));
  assert.equal(w.writer.listOutbox({ status: 'pending' }).length, 1);
  const replayed = await w.writer.replayDerivedEffects(async row => { seen.push(row.eventId); });
  assert.deepEqual(replayed, [event.eventId]);
  assert.deepEqual(seen, [event.eventId, event.eventId]);
  assert.deepEqual(await w.writer.replayDerivedEffects(async row => { seen.push(row.eventId); }), []);
  assert.equal(w.writer.listOutbox({ status: 'completed' })[0].eventId, event.eventId);
});

test('backup.create records its commit point before the next queued mutation', async t => {
  const f = harness(t);
  const w = f.make();
  const gate = deferred(), started = deferred();
  w.controls.backupPrepare = async ({ context }) => {
    started.resolve();
    await gate.promise;
    return { commitGeneration: context.generation };
  };
  const backup = w.writer.backup({ commandId: 'command:backup', payload: { id: 'checkpoint' } });
  await started.promise;
  const queued = w.writer.dispatch({ type: 'test.write', payload: { id: 'after-backup' } });
  gate.resolve();
  const point = await backup;
  await queued;
  assert.equal(point.commitGeneration, 0);
  assert.equal(w.db.get('SELECT commit_generation FROM backup_points WHERE id=?', 'checkpoint').commit_generation, 0);
  assert.equal(w.writer.getCommitGeneration(), 2, 'backup audit and the following mutation have distinct generations');
  assert.equal(w.writer.listOutbox().length, 1, 'checkpoint audit is not mislabeled as a sync or four-store backup event');
});

test('legacy import plus revise is one atomic batch command', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-legacy-batch-'));
  const store = createContextStore({ dbPath: path.join(dir, 'context.db'), now: () => 1000 });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const input = {
    scopeId: 'test:legacy', id: 'legacy:1', content: 'revised content', reason: 'atomic legacy revise',
    legacy: { content: 'original legacy content', timestamp: 10, metadata: { source: 'synthetic' } },
  };
  assert.throws(() => store.reviseLegacyMemory({ ...input, reason: '' }), { code: 'INVALID_INPUT' });
  assert.equal(store.getMemory(input.scopeId, input.id), undefined);
  assert.equal(store.listOutbox().length, 0);
  const revised = store.reviseLegacyMemory(input);
  assert.equal(revised.revision, 2);
  assert.equal(store.versions(input.scopeId, input.id).length, 2);
  assert.equal(store.getCommitGeneration(), 1);
  assert.equal(store.listOutbox().length, 1);
  assert.equal(store.listOutbox()[0].type, 'memory.reviseLegacy');
  assert.deepEqual(new Set(store.changes({ scopeId: input.scopeId }).map(row => row.action)), new Set(['memory.import', 'memory.revise']));
});

const maintenanceReads = {
  list: (service, scopeId) => service.listMemories({ scopeId }),
  search: (service, scopeId) => service.search({ scopeId, query: 'expired synthetic fact' }),
  graph: (service, scopeId) => service.graph({ scopeId }),
  bootstrap: service => service.bootstrap(undefined),
};

for (const [name, invoke] of Object.entries(maintenanceReads)) {
  test(name + ' read side effects use an explicit audited maintenance command', async t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-maintain-'));
    const previousHome = process.env.OPENCONTEXT_HOME;
    process.env.OPENCONTEXT_HOME = dir;
    const store = createContextStore({ dbPath: path.join(dir, 'context.db'), now: () => 1000 });
    const scopeId = 'test:maintain:' + name;
    const memory = store.saveMemory({ scopeId, content: 'expired synthetic fact', expiresAt: 1 });
    const commands = [];
    const localWriter = {
      writerId: 'writer:maintenance-test',
      enqueue(command) { commands.push(command); return store.expireMemories({ scopeId: command.scopeId, limit: 200 }); },
    };
    const service = createContextService({ store, localWriter, legacy: undefined, config: {}, defaultScope: () => scopeId });
    t.after(async () => {
      await service.close();
      if (previousHome === undefined) delete process.env.OPENCONTEXT_HOME; else process.env.OPENCONTEXT_HOME = previousHome;
      rmSync(dir, { recursive: true, force: true });
    });
    await invoke(service, scopeId);
    assert.equal(store.getMemory(scopeId, memory.id).lifecycle, 'retired');
    assert.equal(commands.length, 1);
    assert.equal(commands[0].type, 'maintenance.expire');
    assert.equal(commands[0].effect.readPath, true);
    assert.equal(commands[0].effect.write, true);
  });
}
