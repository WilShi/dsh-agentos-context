import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalWriter, createWriterCoordinator } from '../src/context/local-writer.js';
import { openSqlite } from '../src/context/sqlite.js';
import { createContextStore } from '../src/context/store.js';
import { LibKnowledgeStore } from '../src/knowledge-store.js';

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-writer-coordinator-'));
  const dbs = [openSqlite(path.join(dir, 'context.db')), openSqlite(path.join(dir, 'knowledge.db'))];
  t.after(() => { for (const db of dbs) try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
  return { dir, dbs };
}
function tick() { return new Promise(resolve => setImmediate(resolve)); }

test('WriterCoordinator serializes two databases in one FIFO and preserves independent leases', async t => {
  const f = fixture(t);
  const coordinator = createWriterCoordinator();
  const events = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const commands = {
    'test.async': {
      prepare: async ({ payload }) => { events.push(payload.name + ':start'); if (payload.name === 'a') await gate; return payload; },
      commit: ({ prepared }) => { events.push(prepared.name + ':end'); return prepared; },
    },
  };
  const a = createLocalWriter({ database: f.dbs[0], role: 'context', commands, coordinator });
  const b = createLocalWriter({ database: f.dbs[1], role: 'knowledge', commands, coordinator });
  const first = a.executeAsync({ type: 'test.async', payload: { name: 'a' } });
  const second = b.executeAsync({ type: 'test.async', payload: { name: 'b' } });
  await tick();
  assert.deepEqual(events, ['a:start']);
  assert.equal(a.status().queueDepth, 0);
  assert.equal(b.status().queueDepth, 1);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['a:start', 'a:end', 'b:start', 'b:end']);
  assert.equal(a.status().role, 'context');
  assert.equal(b.status().role, 'knowledge');
  assert.equal(a.status().lease.active, false);
  assert.equal(b.status().lease.active, false);
  await a.close();
  await b.close();
  await coordinator.close();
});

test('WriterCoordinator closes only the requested writer and drains its active command', async t => {
  const f = fixture(t);
  const coordinator = createWriterCoordinator();
  const events = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const commands = {
    'test.async': {
      prepare: async ({ payload }) => { events.push(payload.name + ':start'); if (payload.name === 'a') await gate; return payload; },
      commit: ({ prepared }) => { events.push(prepared.name + ':end'); return prepared; },
    },
  };
  const a = createLocalWriter({ database: f.dbs[0], role: 'context', commands, coordinator });
  const b = createLocalWriter({ database: f.dbs[1], role: 'knowledge', commands, coordinator });
  const first = a.executeAsync({ type: 'test.async', payload: { name: 'a' } });
  const closing = a.close();
  const second = b.executeAsync({ type: 'test.async', payload: { name: 'b' } });
  await tick();
  assert.deepEqual(events, ['a:start']);
  assert.equal(a.closed, true);
  assert.equal(b.closed, false);
  release();
  await Promise.all([first, closing, second]);
  assert.deepEqual(events, ['a:start', 'a:end', 'b:start', 'b:end']);
  assert.equal(a.closeFinished, true);
  assert.equal(b.closeFinished, false);
  await b.close();
  await coordinator.close();
});

test('ContextStore and LibKnowledgeStore share the injected coordinator', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-coordinator-stores-'));
  const coordinator = createWriterCoordinator();
  const context = createContextStore({ dbPath: path.join(dir, 'context.db'), coordinator });
  const knowledge = new LibKnowledgeStore({ dbPath: path.join(dir, 'dsh-knowledge.db'), forceBuiltin: true, provider: null, coordinator });
  t.after(async () => {
    await context.close();
    await knowledge.close();
    await coordinator.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await knowledge.listDocuments({ scopeId: 'local:coordinator', userId: 'local:coordinator', limit: 1 });
  assert.equal(context.localWriter.coordinator, coordinator);
  assert.equal(knowledge.localWriter.coordinator, coordinator);
  assert.notEqual(context.localWriter.database, knowledge.localWriter.database);
  context.saveMemory({ scopeId: 'local:coordinator', content: 'coordinator smoke' });
  assert.equal(context.listMemories({ scopeId: 'local:coordinator' }).length, 1);
});
