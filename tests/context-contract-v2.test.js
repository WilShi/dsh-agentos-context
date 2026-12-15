import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { createOperationsController } from '../src/context/operations.js';
import { exportMemoriesJsonl, MEMORY_EXPORT_FORMAT } from '../src/context/portability.js';
import { createContextService } from '../src/context/service.js';
import { createContextStore } from '../src/context/store.js';
import { createContextVectorIndex } from '../src/context/vector-index.js';
import { LibKnowledgeStore } from '../src/knowledge-store.js';

const execute = promisify(execFile);
const backendUrl = new URL('../src/backend-lib.js', import.meta.url).href;
const openContextUrl = import.meta.resolve('@melandlabs/opencontext');
const scopeId = 'local:p0-012';

function synthetic(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-p0-012-' + label + '-'));
  const cleanup = [];
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, defer(fn) { cleanup.push(fn); } };
}

function syntheticHome(f) {
  const previous = process.env.OPENCONTEXT_HOME;
  process.env.OPENCONTEXT_HOME = f.dir;
  f.defer(() => {
    if (previous === undefined) delete process.env.OPENCONTEXT_HOME;
    else process.env.OPENCONTEXT_HOME = previous;
  });
}

function contextFixture(t, label = 'context') {
  const f = synthetic(t, label);
  const dbPath = path.join(f.dir, 'context.db');
  const store = createContextStore({ dbPath, now: () => 1000 });
  f.defer(() => store.close());
  return { ...f, dbPath, store };
}

// A held SQLite writer lock distinguishes BEGIN IMMEDIATE from deferred BEGIN:
// the former rejects before the mutation body (and now()) runs; the latter lets
// the body start and only fails when its first write tries to upgrade.
test('P0-012 reviewMemory acquires writeTransaction before revision and audit writes', t => {
  const f = contextFixture(t, 'review-write');
  const memory = f.store.saveMemory({ scopeId, content: 'synthetic review candidate' });
  let mutationBodyCalls = 0;
  const instrumented = createContextStore({ dbPath: f.dbPath, now: () => { mutationBodyCalls++; return 2000; } });
  f.defer(() => instrumented.close());
  const lock = new DatabaseSync(f.dbPath);
  f.defer(() => lock.close());
  lock.exec('BEGIN IMMEDIATE');
  f.defer(() => { try { lock.exec('ROLLBACK'); } catch {} });
  try {
    assert.throws(() => instrumented.reviewMemory({
      scopeId, id: memory.id, expectedRevision: 1, action: 'confirm', reason: 'P0-012 transaction probe',
    }), { code: 'STORE_FAILURE' });
    assert.equal(mutationBodyCalls, 0, 'reviewMemory entered its mutation body under readTransaction/deferred BEGIN');
  } finally {
    lock.exec('ROLLBACK');
  }
});

const maintenanceReads = {
  list: (service, scope) => service.listMemories({ scopeId: scope }),
  search: (service, scope) => service.search({ scopeId: scope, query: 'expired synthetic fact' }),
  graph: (service, scope) => service.graph({ scopeId: scope }),
  bootstrap: service => service.bootstrap(undefined),
};

for (const [name, invoke] of Object.entries(maintenanceReads)) {
  test('P0-012 ' + name + ' routes expiry maintenance through LocalWriter, not an implicit read', async t => {
    const f = contextFixture(t, 'maintain-' + name);
    syntheticHome(f);
    const scope = scopeId + ':' + name;
    const memory = f.store.saveMemory({ scopeId: scope, content: 'expired synthetic fact', expiresAt: 1 });
    const expire = f.store.expireMemories;
    let implicitWrites = 0;
    const instrumentedStore = {
      ...f.store,
      expireMemories(input) { implicitWrites++; return expire(input); },
    };
    const commands = [];
    const localWriter = {
      enqueue(command) {
        commands.push(command);
        return expire({ scopeId: command.scopeId, limit: 200 });
      },
    };
    const service = createContextService({
      store: instrumentedStore, localWriter, legacy: undefined, config: {}, defaultScope: () => scope,
    });
    f.defer(() => service.close());
    await invoke(service, scope);
    assert.equal(f.store.getMemory(scope, memory.id).lifecycle, 'retired');
    assert.equal(f.store.versions(scope, memory.id).length, 2, 'maintenance must append an expiry revision');
    assert.deepEqual(
      { implicitWrites, writerCommands: commands.length },
      { implicitWrites: 0, writerCommands: 1 },
      name + ' bypassed the explicit LocalWriter maintenance command queue',
    );
  });
}

test('P0-012 documents/search lazy lexical and vector writes require manifests and a writer lease', async t => {
  const f = synthetic(t, 'lazy-index');
  const queued = [];
  const implicit = [];
  let writerLeaseDepth = 0;
  const localWriter = {
    async execute(command, work) {
      assert.equal(command.effect?.write, true, 'lazy index command needs an EffectManifest write classification');
      assert.equal(command.lease?.writerId, 'writer:p0-012');
      queued.push(command);
      writerLeaseDepth++;
      try { return await work(); } finally { writerLeaseDepth--; }
    },
  };
  const store = new LibKnowledgeStore({
    dbPath: path.join(f.dir, 'dsh-knowledge.db'), forceBuiltin: true, provider: null, localWriter,
  });
  f.defer(() => store.close());
  await store.uploadDocument({
    scopeId, userId: scopeId, filename: 'lazy.txt', mimeType: 'text/plain',
    content: 'alpha synthetic lazy indexing contract', metadata: {},
  });
  assert.equal(queued.length, 1, 'upload must also use the writer lease');
  assert.equal(queued[0].type, 'knowledge.upload');
  queued.length = 0;
  const raw = new DatabaseSync(path.join(f.dir, 'dsh-knowledge.db'));
  raw.exec('DELETE FROM knowledge_terms; UPDATE chunks SET lexicalIndexed=0,lexicalVersion=0; UPDATE documents SET semanticIndexed=0,semanticModel=NULL,semanticDimensions=NULL;');
  raw.close();

  const lexical = store.ensureLexicalIndex.bind(store);
  const vectors = store.ensureScopeVectors.bind(store);
  store.ensureLexicalIndex = async (...args) => {
    if (writerLeaseDepth === 0) implicit.push('lexical');
    return lexical(...args);
  };
  store.ensureScopeVectors = async (...args) => {
    if (writerLeaseDepth === 0) implicit.push('vector');
    return vectors(...args);
  };
  store.provider = {
    embedDocuments: async rows => rows.map(() => [1, 0]),
    embedQuery: async () => [1, 0],
    getDimensions: () => 2,
    getModelName: () => 'p0-012-synthetic-v1',
  };
  store.autoProviderDisabled = false;
  await store.searchKnowledge({ scopeId, userId: scopeId, query: 'alpha', searchMode: 'hybrid', threshold: -1 });

  const verify = new DatabaseSync(path.join(f.dir, 'dsh-knowledge.db'), { readOnly: true });
  const lexicalPending = verify.prepare('SELECT count(*) AS n FROM chunks WHERE lexicalIndexed=0 OR lexicalVersion<3').get().n;
  const semanticPending = verify.prepare('SELECT count(*) AS n FROM documents WHERE semanticIndexed=0').get().n;
  verify.close();
  assert.deepEqual({ lexicalPending, semanticPending }, { lexicalPending: 0, semanticPending: 0 }, 'fixture must prove both lazy writes ran');
  assert.deepEqual(
    { implicit, writerCommands: queued.length },
    { implicit: [], writerCommands: 2 },
    'search performed lazy index writes without EffectManifest + LocalWriter lease',
  );
});

test('P0-012 equal scope filename and first 4096 bytes do not collide or replace document tails', async t => {
  const f = synthetic(t, 'document-id');
  const dbPath = path.join(f.dir, 'dsh-knowledge.db');
  const store = new LibKnowledgeStore({ dbPath, forceBuiltin: true, provider: null });
  f.defer(() => store.close());
  const input = { scopeId, userId: scopeId, filename: 'same.txt', mimeType: 'text/plain', metadata: {} };
  const first = await store.uploadDocument({ ...input, content: 'x'.repeat(4096) + 'tail-A' });
  const second = await store.uploadDocument({ ...input, content: 'x'.repeat(4096) + 'tail-B' });
  const listed = await store.listDocuments({ scopeId, userId: scopeId, limit: 10 });
  const firstChunks = await store.listDocumentChunks({ scopeId, userId: scopeId, id: first.documentId, limit: 100 });
  const secondChunks = await store.listDocumentChunks({ scopeId, userId: scopeId, id: second.documentId, limit: 100 });
  const firstText = firstChunks.chunks.map(row => row.content).join('\n');
  const secondText = secondChunks.chunks.map(row => row.content).join('\n');
  assert.deepEqual(
    {
      distinctIds: new Set([first.documentId, second.documentId]).size,
      documentCount: listed.documents.length,
      firstTailPreserved: firstText.includes('tail-A') && !firstText.includes('tail-B'),
      secondTailPreserved: secondText.includes('tail-B') && !secondText.includes('tail-A'),
    },
    { distinctIds: 2, documentCount: 2, firstTailPreserved: true, secondTailPreserved: true },
    'document ids: ' + first.documentId + ' and ' + second.documentId,
  );
});

async function legacyScenario(t, scenario) {
  const f = synthetic(t, 'legacy-' + scenario);
  const script = `
    process.env.OPENCONTEXT_HOME = ${JSON.stringify(f.dir)};
    const [{ createLibBackend }, oc] = await Promise.all([
      import(${JSON.stringify(backendUrl)}), import(${JSON.stringify(openContextUrl)}),
    ]);
    const scopeId = ${JSON.stringify(scopeId)};
    const backend = createLibBackend({ scopeId, timeoutMs: 1000 });
    const saved = await backend.remember({ userId: scopeId, content: 'synthetic legacy original' });
    const manager = await oc.getRawMessageManager();
    let outcome;
    if (${JSON.stringify(scenario)} === 'revise') {
      manager.storeMessages = async () => { throw Object.assign(new Error('synthetic remember failure'), { code: 'SYNTHETIC_REMEMBER_FAILURE' }); };
      let error = null;
      try { await backend.revise({ id: saved.ids[0], userId: scopeId, content: 'synthetic replacement', reason: 'P0-012' }); }
      catch (caught) { error = caught; }
      const original = await manager.getMessageById(saved.ids[0]);
      const rows = await manager.queryMessages({ userId: scopeId, includeDeprecated: true, limit: 100 });
      outcome = {
        errorCode: error?.code ?? null,
        deprecatedAt: original?.deprecatedAt ?? null,
        successors: rows.filter(row => row.metadata?.supersedes === saved.ids[0]).length,
      };
    } else {
      manager.deprecateMessages = undefined;
      let result = null, error = null;
      try { result = await backend.retire({ id: saved.ids[0], userId: scopeId, reason: 'P0-012' }); }
      catch (caught) { error = caught; }
      outcome = { result, errorCode: error?.code ?? null, unsupportedSurfaced: result?.ok === false || error?.code === 'DEPRECATION_UNSUPPORTED' };
    }
    await backend.dispose();
    process.stdout.write(JSON.stringify(outcome));
  `;
  const { stdout } = await execute(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: path.dirname(new URL(import.meta.url).pathname),
    env: { ...process.env, OPENCONTEXT_HOME: f.dir },
    timeout: 30000,
    windowsHide: true,
  });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

test('P0-012 legacy revise rolls back deprecation when remember fails', async t => {
  const outcome = await legacyScenario(t, 'revise');
  assert.equal(outcome.errorCode, 'SYNTHETIC_REMEMBER_FAILURE');
  assert.equal(outcome.successors, 0);
  assert.equal(outcome.deprecatedAt, null, 'failed successor write left the only old record deprecated');
});

test('P0-012 legacy retire surfaces unsupported deprecation instead of successful no-op', async t => {
  const outcome = await legacyScenario(t, 'retire');
  assert.equal(outcome.unsupportedSurfaced, true, JSON.stringify(outcome));
});

function storageSet(t) {
  const f = synthetic(t, 'storage-roles');
  const paths = {
    context: path.join(f.dir, 'context.db'),
    knowledge: path.join(f.dir, 'dsh-knowledge.db'),
    vectors: path.join(f.dir, 'context.db.vectors'),
    legacy: path.join(f.dir, 'memory', 'store.db'),
  };
  mkdirSync(path.dirname(paths.legacy), { recursive: true });
  const context = createContextStore({ dbPath: paths.context });
  const knowledge = new LibKnowledgeStore({ dbPath: paths.knowledge, forceBuiltin: true, provider: null });
  const vectors = createContextVectorIndex({ dbPath: paths.vectors, provider: { embedQuery: async () => [1, 0] } });
  const legacy = new DatabaseSync(paths.legacy);
  legacy.exec('CREATE TABLE raw_messages(id INTEGER PRIMARY KEY,message_id TEXT,content TEXT)');
  f.defer(() => context.close());
  f.defer(() => knowledge.close());
  f.defer(() => vectors.close());
  f.defer(() => legacy.close());
  return { ...f, paths, context, knowledge, vectors, legacy };
}

function tables(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name));
}

function tablesAtPath(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return tables(db); } finally { db.close(); }
}

test('P0-012 context knowledge vectors and legacy databases retain distinct roles', async t => {
  const f = storageSet(t);
  await f.knowledge.listDocuments({ scopeId, userId: scopeId, limit: 1 });
  const contextTables = tablesAtPath(f.paths.context);
  const knowledgeTables = tablesAtPath(f.paths.knowledge);
  const vectorTables = tablesAtPath(f.paths.vectors);
  const legacyTables = tables(f.legacy);
  assert.ok(contextTables.has('ctx_memory_revisions') && !contextTables.has('documents') && !contextTables.has('context_vectors') && !contextTables.has('raw_messages'));
  assert.ok(knowledgeTables.has('documents') && !knowledgeTables.has('ctx_memory_revisions') && !knowledgeTables.has('context_vectors') && !knowledgeTables.has('raw_messages'));
  assert.ok(vectorTables.has('context_vectors') && !vectorTables.has('ctx_memory_revisions') && !vectorTables.has('documents') && !vectorTables.has('raw_messages'));
  assert.ok(legacyTables.has('raw_messages') && !legacyTables.has('ctx_memory_revisions') && !legacyTables.has('documents') && !legacyTables.has('context_vectors'));
});

test('P0-012 disaster recovery backup declares every authority and marks vectors derived', async t => {
  const f = storageSet(t);
  await f.knowledge.listDocuments({ scopeId, userId: scopeId, limit: 1 });
  const operations = createOperationsController({
    dbPath: f.paths.context,
    knowledgeDbPath: f.paths.knowledge,
    vectorDbPath: f.paths.vectors,
    legacyDbPath: f.paths.legacy,
    service: { listScopes: async () => [] },
    vectorIndex: f.vectors,
    backupDir: path.join(f.dir, 'backups'),
  });
  const backup = await operations.backup({ name: 'p0-012-full.db' });
  assert.equal(backup.format, 'VaultDisasterRecoveryBackup');
  assert.deepEqual(
    backup.manifest.authorities.map(row => row.path).sort(),
    [f.paths.context, f.paths.knowledge, f.paths.legacy].sort(),
  );
  assert.ok(backup.manifest.derived.some(row => row.path === f.paths.vectors && row.rebuildable === true));
  assert.ok(backup.manifest.syncState, 'full recovery must include synchronization state');
});

test('P0-012 latest-only JSONL remains PortableMemoryExport, never full backup or sync', t => {
  const f = contextFixture(t, 'latest-only');
  const older = f.store.saveMemory({ scopeId, content: 'old synthetic revision' });
  const current = f.store.reviseMemory({ scopeId, id: older.id, expectedRevision: 1, content: 'current synthetic revision', reason: 'P0-012' });
  const exported = exportMemoriesJsonl([older, current], { exportedAt: '2026-01-01T00:00:00.000Z' });
  const lines = exported.trim().split('\n').map(line => JSON.parse(line));
  const header = lines[0];
  assert.equal(header.format, MEMORY_EXPORT_FORMAT);
  assert.equal(header.revisionPolicy, 'latest-only');
  assert.equal(header.count, 1);
  assert.equal(lines.length, 2);
  assert.equal(lines[1].data.content, current.content);
  assert.notEqual(header.format, 'VaultDisasterRecoveryBackup');
  assert.notEqual(header.format, 'SyncEnvelope');
  assert.equal(lines[1].type, 'memory');
  assert.equal(lines[1].eventId, undefined);
  assert.equal(lines[1].origin, undefined);
  assert.equal(lines[1].payload, undefined);
});

async function syncContract() {
  try {
    return await import('../src/context/sync.js');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error.message).includes('sync.js')) {
      assert.fail('P1-119 sync contract module is absent: implement MutationEvent/SyncEnvelope before relay or E2EE');
    }
    throw error;
  }
}

function mutationFixture() {
  const origin = { vaultId: 'vault:p0-012', deviceId: 'device:a', deviceGeneration: 2, sourceId: 'source:a:9' };
  return {
    origin,
    deviceCounter: 9,
    payload: {
      source: { id: origin.sourceId, scopeId, content: 'synthetic canonical source', kind: 'manual', actorRole: 'human', complete: true, recordedAt: 1000, lineageId: null },
      memory: { id: 'memory:shared', scopeId, revision: 9, sourceId: origin.sourceId, content: 'canonical memory', lifecycle: 'active', recordedAt: 1000 },
      mentions: [{ memoryId: 'memory:shared', revision: 9, entityId: 'entity:a' }],
      entities: [{ id: 'entity:a', scopeId, revision: 4, name: 'Alpha', type: 'Person', aliases: ['Alpha', 'A'] }],
      relations: [{ id: 'relation:a', scopeId, revision: 2, subjectId: 'entity:a', objectId: 'entity:b', predicate: 'depends_on', status: 'confirmed' }],
      redirects: [{ fromId: 'entity:old', toId: 'entity:a', recordedAt: 1000 }],
      aliases: [
        { entityId: 'entity:a', type: 'Person', aliasKey: 'alpha', label: 'Alpha' },
        { entityId: 'entity:a', type: 'Person', aliasKey: 'a', label: 'A' },
      ],
    },
  };
}

test('P0-012 sync skeleton: event identity is stable vault/device/counter, not random audit UUID', async () => {
  const sync = await syncContract();
  assert.equal(typeof sync.createMutationEvent, 'function');
  const fixture = mutationFixture();
  const event = sync.createMutationEvent(fixture);
  const replay = sync.createMutationEvent(fixture);
  assert.equal(event.eventId, replay.eventId);
  assert.deepEqual(event.origin, fixture.origin);
  assert.equal(event.deviceCounter, 9);
  assert.notEqual(event.eventId, sync.createMutationEvent({ ...fixture, deviceCounter: 10 }).eventId);
  assert.ok(!String(event.eventId).startsWith('change:'));
});

test('P0-012 sync skeleton: dual-device revision N includes device generation and source identity', async () => {
  const sync = await syncContract();
  assert.equal(typeof sync.originRevisionIdentity, 'function');
  const fixture = mutationFixture();
  const revision = { scopeId, id: fixture.payload.memory.id, revision: 9, origin: fixture.origin };
  const a = sync.originRevisionIdentity(revision);
  assert.deepEqual(a, sync.originRevisionIdentity(revision));
  assert.notDeepEqual(a, sync.originRevisionIdentity({ ...revision, origin: { ...fixture.origin, deviceId: 'device:b' } }));
  assert.notDeepEqual(a, sync.originRevisionIdentity({ ...revision, origin: { ...fixture.origin, deviceGeneration: 3 } }));
  assert.notDeepEqual(a, sync.originRevisionIdentity({ ...revision, origin: { ...fixture.origin, sourceId: 'source:b:9' } }));
});

test('P0-012 sync skeleton: full canonical payload rejects aliases DELETE plus rebuild as sync', async () => {
  const sync = await syncContract();
  const fixture = mutationFixture();
  const event = sync.createMutationEvent(fixture);
  assert.deepEqual(event.payload, fixture.payload);
  for (const key of ['source', 'memory', 'mentions', 'entities', 'relations', 'redirects', 'aliases']) assert.ok(Object.hasOwn(event.payload, key), key);
  const rawAliasSql = structuredClone(fixture);
  rawAliasSql.payload = { sql: 'DELETE FROM ctx_entity_aliases WHERE entity_id=?; INSERT INTO ctx_entity_aliases VALUES (...) ' };
  assert.throws(() => sync.createMutationEvent(rawAliasSql), { code: 'INCOMPLETE_CANONICAL_PAYLOAD' });
  const missingAliases = structuredClone(fixture);
  delete missingAliases.payload.aliases;
  assert.throws(() => sync.createMutationEvent(missingAliases), { code: 'INCOMPLETE_CANONICAL_PAYLOAD' });
});

test('P0-012 sync skeleton: applyRemoteBatch requires LocalWriter and forbids saveMemory replay', async () => {
  const sync = await syncContract();
  assert.equal(typeof sync.applyRemoteBatch, 'function');
  const event = sync.createMutationEvent(mutationFixture());
  await assert.rejects(() => sync.applyRemoteBatch({ events: [event] }), { code: 'LOCAL_WRITER_REQUIRED' });
  await assert.rejects(() => sync.applyRemoteBatch({
    events: [event],
    saveMemory: input => ({ ...input, id: 'memory:new-uuid', revision: 1 }),
  }), { code: 'LOCAL_WRITER_REQUIRED' });
});
