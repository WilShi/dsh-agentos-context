import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createWriterCoordinator } from '../src/context/local-writer.js';
import { createContextStore } from '../src/context/store.js';
import { createContextVectorIndex } from '../src/context/vector-index.js';
import { createOperationsController, verifyRecoveryPackage, restoreRecoveryPackage } from '../src/context/operations.js';
import { LibKnowledgeStore } from '../src/knowledge-store.js';
import { createLibBackend } from '../src/backend-lib.js';

const SCOPE = 'local:production-integration';
const SECRET = '0123456789abcdef0123456789abcdef';

function memoryRows(filePath) {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try { return db.prepare('SELECT content FROM ctx_memory_revisions ORDER BY rowid').all().map(row => row.content); }
  finally { db.close(); }
}

async function fixture(t, { legacy = true, provider } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentos-production-integration-'));
  const paths = {
    context: path.join(root, 'context.db'),
    knowledge: path.join(root, 'dsh-knowledge.db'),
    legacy: path.join(root, 'memory', 'store.db'),
    vectors: path.join(root, 'context.db.vectors'),
    backups: path.join(root, 'backups'),
  };
  const coordinator = createWriterCoordinator();
  const context = createContextStore({ dbPath: paths.context, coordinator });
  const knowledge = new LibKnowledgeStore({ dbPath: paths.knowledge, forceBuiltin: true, provider: null, coordinator });
  await knowledge.listDocuments({ scopeId: SCOPE, userId: SCOPE, limit: 1 });
  const vectors = createContextVectorIndex({
    dbPath: paths.vectors,
    coordinator,
    listMemories: input => context.listRetrievalMemories(input),
    provider: provider ?? {
      getModelName: () => 'production-test-model',
      isConfigured: async () => true,
      embedQuery: async text => [String(text).length + 1, 1],
    },
  });
  if (legacy) {
    await mkdir(path.dirname(paths.legacy), { recursive: true });
    const db = new DatabaseSync(paths.legacy);
    db.exec('PRAGMA user_version=11; PRAGMA application_id=1011; CREATE TABLE records(id TEXT PRIMARY KEY,value TEXT NOT NULL);');
    db.prepare('INSERT INTO records VALUES (?,?)').run('synthetic', 'legacy-before');
    db.close();
  }
  t.after(async () => {
    await Promise.allSettled([vectors.close(), knowledge.close(), context.close()]);
    await coordinator.close();
    await rm(root, { recursive: true, force: true });
  });
  const service = {
    listScopes: async () => [{ id: SCOPE, count: context.listMemories({ scopeId: SCOPE }).length }],
    metrics: () => ({ synthetic: true }),
  };
  return { root, paths, coordinator, context, knowledge, vectors, service };
}

function operations(f, extra = {}) {
  return createOperationsController({
    disasterRecovery: true,
    dbPath: f.paths.context,
    knowledgeDbPath: f.paths.knowledge,
    legacyDbPath: f.paths.legacy,
    vectorDbPath: f.paths.vectors,
    service: f.service,
    vectorIndex: f.vectors,
    syncState: { schemaVersion: 1, cursor: 17, cursors: { 'device:test': 17 }, outbox: [] },
    revocationLedger: [],
    localWriter: f.context.localWriter,
    knowledgeLocalWriter: f.knowledge.localWriter,
    coordinator: f.coordinator,
    commitPoints: () => ({
      context: f.context.getCommitGeneration(),
      knowledge: f.knowledge.localWriter.getCommitGeneration(),
      vectors: f.vectors.generation(),
    }),
    backupDir: f.paths.backups,
    ...extra,
  });
}

test('production context+knowledge+vector share FIFO, commit derived effects, and backup a fenced restore point', async t => {
  const f = await fixture(t);
  assert.equal(f.context.localWriter.coordinator, f.coordinator);
  assert.equal(f.knowledge.localWriter.coordinator, f.coordinator);
  assert.equal(f.vectors.localWriter.coordinator, f.coordinator);
  assert.notEqual(f.context.localWriter.database, f.knowledge.localWriter.database);
  assert.notEqual(f.context.localWriter.database, f.vectors.localWriter.database);

  const saved = f.context.saveMemory({ scopeId: SCOPE, content: 'before-backup', kind: 'fact' });
  const sourceEvent = f.context.listOutbox({ status: 'pending' }).at(-1);
  assert.ok(sourceEvent?.eventId);
  await f.vectors.enqueue(saved, { eventId: sourceEvent.eventId, sourceWriter: f.context.localWriter });
  assert.equal(f.context.listOutbox().find(row => row.eventId === sourceEvent.eventId)?.status, 'completed');
  const commandCount = f.vectors.localWriter.database.get("SELECT count(*) AS n FROM ctx_writer_commands WHERE kind='vector.upsert'").n;
  await f.vectors.enqueue(saved, { eventId: sourceEvent.eventId, sourceWriter: f.context.localWriter });
  await f.vectors.ack(f.context.localWriter, sourceEvent.eventId);
  assert.equal(f.vectors.localWriter.database.get("SELECT count(*) AS n FROM ctx_writer_commands WHERE kind='vector.upsert'").n, commandCount, 'derived event replay is idempotent');
  assert.equal((await f.vectors.search({ scopeId: SCOPE, query: 'before', limit: 3 }))[0]?.id, saved.id);
  assert.equal(await f.vectors.backfill(SCOPE), 1);
  await f.vectors.remove(SCOPE, saved.id);
  await f.vectors.backfill(SCOPE);

  let blockedWriteCode;
  let queuedVectorWrite;
  const controller = operations(f, {
    hooks: {
      afterSnapshot() {
        assert.equal(f.coordinator.current?.writer, f.context.localWriter);
        try { f.context.saveMemory({ scopeId: SCOPE, content: 'must-not-write-during-backup' }); }
        catch (error) { blockedWriteCode = error?.code; }
        // Async derived work joins the same FIFO instead of bypassing the backup.
        queuedVectorWrite = f.vectors.enqueue(saved);
      },
    },
  });
  const backup = await controller.backup({ name: 'production.db' });
  assert.equal(blockedWriteCode, 'WRITER_QUEUE_BUSY');
  await queuedVectorWrite;
  assert.equal(backup.format, 'VaultDisasterRecoveryBackup');
  assert.equal(backup.manifest.manifestType, 'BackupManifest');
  assert.equal(backup.manifest.committed, true);
  assert.deepEqual(backup.manifest.authorities.map(row => row.id), ['context', 'knowledge', 'legacy']);
  assert.deepEqual(backup.manifest.missingAuthorities, []);
  assert.equal(backup.manifest.syncCursor, 17);
  assert.equal(backup.manifest.consistency.fenced, true);
  assert.equal(typeof backup.manifest.consistency.writerFence.fencingToken, 'number');
  assert.equal(backup.manifest.consistency.commitPoints.vectors, backup.manifest.derivedIndexGenerations.vectors);
  assert.ok(backup.manifest.consistency.commitPoints.context > 0);
  const vectorMarker = backup.manifest.derived.find(row => row.id === 'vectors');
  assert.equal(vectorMarker.included, false);
  assert.equal(vectorMarker.rebuildable, true);
  assert.ok(vectorMarker.generation > 0);
  assert.equal(backup.generatedRecoverySecret, true);
  assert.equal(backup.recoverySecretPersistence, 'user-save-required');
  assert.ok(backup.recoverySecret);
  const manifestDisk = await readFile(backup.manifestPath, 'utf8');
  const packageDisk = await readFile(backup.recoveryPackagePath, 'utf8');
  assert.equal(manifestDisk.includes(backup.recoverySecret), false);
  assert.equal(packageDisk.includes(backup.recoverySecret), false);
  const receipt = f.context.localWriter.database.get("SELECT result_json FROM ctx_writer_commands WHERE kind='backup.create' ORDER BY seq DESC LIMIT 1");
  assert.equal(receipt.result_json.includes(backup.recoverySecret), false);
  assert.ok((await controller.listBackups()).some(row => row.backupId === backup.backupId));
  const verified = await controller.verifyBackup({ backupId: backup.backupId, recoverySecret: backup.recoverySecret });
  assert.equal(verified.ok, true);
  assert.deepEqual(verified.authorities, ['context', 'knowledge', 'legacy']);

  // A later authoritative commit is live but cannot enter the earlier snapshot.
  f.context.saveMemory({ scopeId: SCOPE, content: 'after-backup', kind: 'fact' });
  const destinationDir = path.join(f.root, 'restored');
  const restored = await controller.restoreBackup({ backupId: backup.backupId, recoverySecret: backup.recoverySecret, destinationDir });
  assert.equal(restored.ok, true);
  const restoredMemory = memoryRows(path.join(destinationDir, 'context.db'));
  assert.ok(restoredMemory.includes('before-backup'));
  assert.equal(restoredMemory.includes('after-backup'), false);
  assert.equal(restoredMemory.includes('must-not-write-during-backup'), false);
  assert.equal(existsSync(path.join(destinationDir, 'memory', 'store.db')), true);

  // A derived effect may finish while the vector sidecar is closing; its source
  // acknowledgement must complete before the authoritative stores close.
  const closingSave = f.context.saveMemory({ scopeId: SCOPE, content: 'closing-drain', kind: 'fact' });
  const closingEvent = f.context.listOutbox({ status: 'pending' }).at(-1);
  const finalDerived = f.vectors.enqueue(closingSave, { eventId: closingEvent.eventId, sourceWriter: f.context.localWriter });
  await Promise.all([finalDerived, f.vectors.close()]);
  assert.equal(f.context.listOutbox().find(row => row.eventId === closingEvent.eventId)?.status, 'completed');
  await Promise.all([f.knowledge.close(), f.context.close()]);
  assert.equal(f.vectors.localWriter.closeFinished, true);
  assert.equal(f.knowledge.localWriter.closeFinished, true);
  assert.equal(f.context.localWriter.closeFinished, true);
  await f.coordinator.close();
  assert.equal(f.coordinator.closeFinished, true);
});

test('fresh installs mark missing legacy optional and restore without fabricating it', async t => {
  const f = await fixture(t, { legacy: false });
  f.context.saveMemory({ scopeId: SCOPE, content: 'new-install', kind: 'fact' });
  assert.equal(existsSync(f.paths.legacy), false);
  const controller = operations(f, { legacyOptional: true, recoverySecret: SECRET });
  const backup = await controller.backup({ name: 'fresh.db' });
  assert.deepEqual(backup.manifest.authorities.map(row => row.id), ['context', 'knowledge']);
  assert.deepEqual(backup.manifest.missingAuthorities.map(row => ({ id: row.id, optional: row.optional, included: row.included })), [{ id: 'legacy', optional: true, included: false }]);
  assert.equal(existsSync(f.paths.legacy), false, 'backup must not create an empty legacy authority');
  const verified = await verifyRecoveryPackage({ backupDir: f.paths.backups, backupId: backup.backupId, recoverySecret: SECRET });
  assert.deepEqual(verified.authorities, ['context', 'knowledge']);
  assert.equal(verified.missingAuthorities[0].id, 'legacy');
  const destinationDir = path.join(f.root, 'restored-fresh');
  const restored = await restoreRecoveryPackage({ backupDir: f.paths.backups, backupId: backup.backupId, recoverySecret: SECRET, destinationDir });
  assert.equal(restored.missingAuthorities[0].reason, 'not-installed');
  assert.equal(existsSync(path.join(destinationDir, 'context.db')), true);
  assert.equal(existsSync(path.join(destinationDir, 'dsh-knowledge.db')), true);
  assert.equal(existsSync(path.join(destinationDir, 'memory', 'store.db')), false);
});


test('lib backend exposes controlled production storage paths and initializes only knowledge', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentos-production-backend-'));
  const coordinator = createWriterCoordinator();
  const knowledgeDbPath = path.join(root, 'dsh-knowledge.db');
  const legacyDbPath = path.join(root, 'memory', 'store.db');
  const syncState = { schemaVersion: 1, cursor: 23, cursors: {} };
  const revocationLedger = [];
  const backend = createLibBackend({ scopeId: SCOPE }, { knowledgeDbPath, legacyDbPath, coordinator, syncState, revocationLedger });
  t.after(async () => {
    await backend.dispose();
    await coordinator.close();
    await rm(root, { recursive: true, force: true });
  });
  const initial = backend.getOperationsState();
  assert.equal(initial.knowledgeDbPath, knowledgeDbPath);
  assert.equal(initial.legacyDbPath, legacyDbPath);
  assert.equal(initial.coordinator, coordinator);
  assert.equal(initial.syncState, syncState);
  assert.equal(initial.revocationLedger, revocationLedger);
  const ready = backend.ensureKnowledgeStorage();
  assert.equal(ready.knowledgeLocalWriter.coordinator, coordinator);
  assert.equal(existsSync(knowledgeDbPath), true);
  assert.equal(existsSync(legacyDbPath), false);
});

test('a stale vector epoch rejects commit and leaves the source effect pending', async t => {
  let release;
  let started;
  const gate = new Promise(resolve => { release = resolve; });
  const began = new Promise(resolve => { started = resolve; });
  let first = true;
  const provider = {
    getModelName: () => 'fencing-test',
    isConfigured: async () => true,
    async embedQuery(text) {
      if (first) { first = false; started(); await gate; }
      return [String(text).length + 1, 1];
    },
  };
  const f = await fixture(t, { legacy: false, provider });
  const saved = f.context.saveMemory({ scopeId: SCOPE, content: 'stale-epoch', kind: 'fact' });
  const sourceEvent = f.context.listOutbox({ status: 'pending' }).at(-1);
  const writing = f.vectors.enqueue(saved, { eventId: sourceEvent.eventId, sourceWriter: f.context.localWriter });
  await began;
  const external = new DatabaseSync(f.paths.vectors);
  external.prepare("UPDATE ctx_writer_lease SET epoch=epoch+1,writer_id='writer:external',incarnation_id='incarnation:external',active=1 WHERE singleton=1").run();
  external.close();
  release();
  await writing;
  assert.equal(f.vectors.lastError(), 'STALE_WRITER');
  assert.equal(f.context.listOutbox().find(row => row.eventId === sourceEvent.eventId)?.status, 'pending');
  assert.equal(f.vectors.localWriter.database.get('SELECT count(*) AS n FROM context_vectors').n, 0);
});
