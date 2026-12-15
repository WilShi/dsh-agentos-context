import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createOperationsController,
  createVaultDisasterRecoveryBackup,
  listCommittedBackups,
  restoreRecoveryPackage,
  verifyRecoveryPackage,
} from '../src/context/operations.js';

const RECOVERY_SECRET = '0123456789abcdef0123456789abcdef';
const delay = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentos-backup-v2-'));
  const connections = [];
  t.after(async () => {
    for (const db of connections.reverse()) {
      try { db.close(); } catch { /* already closed */ }
    }
    await rm(root, { recursive: true, force: true });
  });
  async function database(relative, version, initial = 'before') {
    const filePath = path.join(root, relative);
    await mkdir(path.dirname(filePath), { recursive: true });
    const db = new DatabaseSync(filePath);
    connections.push(db);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE records(id TEXT PRIMARY KEY,value TEXT NOT NULL); PRAGMA user_version=' + version + '; PRAGMA application_id=' + (1000 + version) + ';');
    db.prepare('INSERT INTO records VALUES (?,?)').run('before', initial);
    return { db, filePath };
  }
  const context = await database('context.db', 2, 'context-before');
  const knowledge = await database('dsh-knowledge.db', 7, 'knowledge-before');
  const legacy = await database('memory/store.db', 11, 'legacy-before');
  const vectors = await database('context.db.vectors', 4, 'derived-only');
  const backupDir = path.join(root, 'backups');
  const base = {
    dbPath: context.filePath,
    knowledgeDbPath: knowledge.filePath,
    legacyDbPath: legacy.filePath,
    vectorDbPath: vectors.filePath,
    vectorIndex: { generation: () => 9, lastError: () => null },
    backupDir,
    recoverySecret: RECOVERY_SECRET,
    syncState: { schemaVersion: 1, cursor: 12, cursors: { 'device:a': 12 }, outbox: [{ eventId: 'event:synthetic' }] },
    revocationLedger: {
      entries: [
        { sequence: 1, record: { op: 'retire', objectHmac: 'opaque:one' } },
        { sequence: 2, record: { op: 'deny', objectHmac: 'opaque:two' } },
      ],
      tombstoneHighWaterMark: 2,
    },
    casObjects: [{ id: 'evidence:synthetic', kind: 'cas', data: Buffer.from('immutable synthetic evidence') }],
    recoveryPrerequisites: {
      identityRoot: { format: 'SyntheticIdentityRoot', rootId: 'identity:synthetic', secret: 'identity-private-material' },
      rosterEpoch: 3,
      roster: { epoch: 3, devices: [{ id: 'device:a', revoked: false }] },
      retrieval: { schemaVersion: 2, lexicalReady: true },
    },
    securityScopes: [{ scopeId: 'scope:synthetic', securityEpoch: 5 }],
  };
  function options(extra = {}) { return { ...base, ...extra }; }
  function controller(extra = {}) {
    return createOperationsController({
      ...options(extra),
      service: { listScopes: async () => [], metrics: () => ({ synthetic: true }) },
    });
  }
  return { root, context, knowledge, legacy, vectors, backupDir, base, options, controller };
}

function rows(filePath) {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try { return db.prepare('SELECT id,value FROM records ORDER BY id').all().map(row => ({ ...row })); }
  finally { db.close(); }
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

function crash() {
  throw Object.assign(new Error('synthetic process crash'), { code: 'SIMULATED_BACKUP_CRASH' });
}

test('P1-112 committed manifest and offline RecoveryPackage restore every authority, not vectors', async t => {
  const f = await fixture(t);
  const backup = await createVaultDisasterRecoveryBackup(f.options({ name: 'full.db' }));
  assert.equal(backup.format, 'VaultDisasterRecoveryBackup');
  assert.equal(backup.manifest.manifestType, 'BackupManifest');
  assert.equal(backup.manifest.schemaVersion, 1);
  assert.equal(backup.manifest.committed, true);
  assert.deepEqual(backup.manifest.authorities.map(row => row.path).sort(), [f.base.dbPath, f.base.knowledgeDbPath, f.base.legacyDbPath].sort());
  assert.deepEqual(backup.manifest.authorities.map(row => row.schemaVersion), [2, 7, 11]);
  assert.equal(backup.manifest.objectManifest.objects.some(row => row.id.includes('vectors')), false);
  const vector = backup.manifest.derived.find(row => row.path === f.base.vectorDbPath);
  assert.equal(vector.rebuildable, true);
  assert.equal(vector.authoritative, false);
  assert.equal(vector.included, false);
  assert.equal(backup.manifest.derivedIndexGenerations.vectors, 9);
  assert.equal(backup.manifest.syncCursor, 12);
  assert.equal(backup.manifest.syncState.cursors['device:a'], 12);
  assert.equal(backup.manifest.ledgerCheckpoint, 2);
  assert.deepEqual(backup.manifest.ledgerCoverage, { start: 0, end: 2 });
  assert.equal(backup.manifest.ledgerSegments.length, 1);
  assert.equal(backup.recoveryPackage.backupManifestHash, backup.manifestHash);
  assert.equal(backup.recoveryPackage.manifestSummary.objectManifestHash, backup.objectManifest.manifestHash);
  assert.equal(backup.recoveryPackage.rosterEpoch, undefined, 'roster remains inside encrypted prerequisites');
  assert.equal(JSON.stringify(backup.recoveryPackage).includes(RECOVERY_SECRET), false);
  assert.equal(JSON.stringify(backup.recoveryPackage).includes('identity-private-material'), false);
  assert.equal(JSON.stringify(backup.manifest).includes(RECOVERY_SECRET), false);

  const verification = await verifyRecoveryPackage({
    manifestPath: backup.manifestPath,
    recoveryPackagePath: backup.recoveryPackagePath,
    recoverySecret: RECOVERY_SECRET,
  });
  assert.equal(verification.ok, true);
  assert.equal(verification.objectsVerified, 5);
  assert.deepEqual(verification.authorities, ['context', 'knowledge', 'legacy']);

  const destinationDir = path.join(f.root, 'restored');
  const restored = await restoreRecoveryPackage({
    manifestPath: backup.manifestPath,
    recoveryPackagePath: backup.recoveryPackagePath,
    recoverySecret: RECOVERY_SECRET,
    destinationDir,
  });
  assert.equal(restored.ok, true);
  assert.equal(rows(path.join(destinationDir, 'context.db'))[0].value, 'context-before');
  assert.equal(rows(path.join(destinationDir, 'dsh-knowledge.db'))[0].value, 'knowledge-before');
  assert.equal(rows(path.join(destinationDir, 'memory', 'store.db'))[0].value, 'legacy-before');
  const sync = await readJson(path.join(destinationDir, 'sync-state.json'));
  assert.equal(sync.cursor, 12);
  assert.equal(sync.outbox[0].eventId, 'event:synthetic');
  const identity = await readJson(path.join(destinationDir, 'recovery', 'identity.json'));
  assert.equal(identity.identityRoot.rootId, 'identity:synthetic');
  assert.equal(identity.rosterEpoch, 3);
  assert.equal(identity.retrieval.lexicalReady, true);
  const ledger = await readJson(path.join(destinationDir, 'revocation-ledger.json'));
  assert.equal(ledger.entries.length, 2);
  assert.equal(ledger.segments[0].hash, backup.manifest.ledgerSegments[0].hash);
  assert.equal(restored.derivedRebuild[0].rebuildRequired, true);
  await assert.rejects(readFile(path.join(destinationDir, 'context.db.vectors')), { code: 'ENOENT' });
});

test('P1-112 continuous writes after the SQLite snapshot never enter an earlier commit', async t => {
  const f = await fixture(t);
  let sequence = 0;
  let writing = true;
  const insert = value => f.context.db.prepare('INSERT OR REPLACE INTO records VALUES (?,?)').run(value, value);
  let timer;
  t.after(() => clearInterval(timer));
  try {
    const backup = await createVaultDisasterRecoveryBackup(f.options({
      hooks: {
        async afterSnapshot() {
          insert('after-snapshot');
          timer = setInterval(() => {
            if (writing) insert('continuous-' + sequence++);
          }, 1);
        },
        async afterObjectUpload() { await delay(); },
      },
    }));
    writing = false;
    clearInterval(timer);
    assert.ok(rows(f.base.dbPath).length > 1, 'live synthetic database must continue changing');
    const destinationDir = path.join(f.root, 'restored');
    await restoreRecoveryPackage({ backupDir: f.backupDir, backupId: backup.backupId, recoverySecret: RECOVERY_SECRET, destinationDir });
    assert.deepEqual(rows(path.join(destinationDir, 'context.db')), [{ id: 'before', value: 'context-before' }]);
  } finally {
    writing = false;
    clearInterval(timer);
  }
});

test('P1-112 upload and pre-commit crashes leave no selectable BackupManifest or success timestamp', async t => {
  for (const stage of ['afterObjectUpload', 'beforeCommit']) {
    await t.test(stage, async () => {
      const f = await fixture(t);
      let backupId;
      const operations = f.controller({
        hooks: {
          [stage]: payload => { backupId = payload.backupId; crash(); },
        },
      });
      await assert.rejects(operations.backup({ name: stage + '.db' }), { code: 'SIMULATED_BACKUP_CRASH' });
      assert.ok(backupId);
      assert.deepEqual(await listCommittedBackups({ backupDir: f.backupDir }), []);
      assert.equal((await operations.health()).lastBackupAt, null);
      await assert.rejects(verifyRecoveryPackage({ backupDir: f.backupDir, backupId, recoverySecret: RECOVERY_SECRET }), { code: 'BACKUP_NOT_COMMITTED' });
    });
  }
});

test('P1-112 crash immediately after atomic commit leaves one complete recoverable point', async t => {
  const f = await fixture(t);
  let committed;
  const operations = f.controller({
    hooks: {
      afterCommit(payload) { committed = payload; crash(); },
    },
  });
  await assert.rejects(operations.backup(), { code: 'SIMULATED_BACKUP_CRASH' });
  const backups = await listCommittedBackups({ backupDir: f.backupDir });
  assert.equal(backups.length, 1);
  assert.equal(backups[0].backupId, committed.backupId);
  const verification = await verifyRecoveryPackage({ backupDir: f.backupDir, backupId: committed.backupId, recoverySecret: committed.recoverySecret });
  assert.equal(verification.ok, true);
  const restored = await restoreRecoveryPackage({
    backupDir: f.backupDir,
    backupId: committed.backupId,
    recoverySecret: committed.recoverySecret,
    destinationDir: path.join(f.root, 'restored'),
  });
  assert.equal(restored.ok, true);
});

test('P1-112 ciphertext tampering, missing CAS objects, and manifest/package tampering fail closed', async t => {
  for (const mode of ['tamper-object', 'missing-object', 'tamper-manifest', 'tamper-package']) {
    await t.test(mode, async () => {
      const f = await fixture(t);
      const backup = await createVaultDisasterRecoveryBackup(f.options());
      if (mode === 'tamper-object' || mode === 'missing-object') {
        const entry = backup.objectManifest.objects.find(row => row.kind === 'cas');
        const objectPath = path.join(f.backupDir, 'cas', entry.encryptedHash);
        if (mode === 'tamper-object') await appendFile(objectPath, Buffer.from([0]));
        else await rm(objectPath);
      } else if (mode === 'tamper-manifest') {
        const manifest = await readJson(backup.manifestPath);
        manifest.syncCursor = 999;
        await writeFile(backup.manifestPath, JSON.stringify(manifest));
      } else {
        const recoveryPackage = await readJson(backup.recoveryPackagePath);
        recoveryPackage.restoreLayout.context = 'renamed.db';
        await writeFile(backup.recoveryPackagePath, JSON.stringify(recoveryPackage));
      }
      const code = mode === 'tamper-object' ? 'BACKUP_OBJECT_HASH_MISMATCH'
        : mode === 'missing-object' ? 'BACKUP_OBJECT_MISSING'
          : mode === 'tamper-manifest' ? 'BACKUP_MANIFEST_HASH_MISMATCH'
            : 'RECOVERY_PACKAGE_HASH_MISMATCH';
      await assert.rejects(verifyRecoveryPackage({ backupDir: f.backupDir, backupId: backup.backupId, recoverySecret: RECOVERY_SECRET }), { code });
      await assert.rejects(restoreRecoveryPackage({
        backupDir: f.backupDir,
        backupId: backup.backupId,
        recoverySecret: RECOVERY_SECRET,
        destinationDir: path.join(f.root, 'restored'),
      }), { code });
    });
  }
});

test('P1-112 missing or wrong recovery secret has no recovery bypass', async t => {
  const f = await fixture(t);
  const backup = await createVaultDisasterRecoveryBackup(f.options());
  await assert.rejects(verifyRecoveryPackage({ backupDir: f.backupDir, backupId: backup.backupId }), { code: 'RECOVERY_SECRET_REQUIRED' });
  await assert.rejects(restoreRecoveryPackage({
    backupDir: f.backupDir,
    backupId: backup.backupId,
    destinationDir: path.join(f.root, 'restored'),
  }), { code: 'RECOVERY_SECRET_REQUIRED' });
  await assert.rejects(verifyRecoveryPackage({
    backupDir: f.backupDir,
    backupId: backup.backupId,
    recoverySecret: 'wrong-wrong-wrong-wrong-wrong',
  }), { code: 'RECOVERY_SECRET_INVALID' });
  await assert.rejects(createVaultDisasterRecoveryBackup(f.options({ recoverySecret: 'short' })), { code: 'WEAK_RECOVERY_SECRET' });
});

test('P1-112 missing revocation intervals fail closed and valid continuations require replay', async t => {
  const f = await fixture(t);
  const backup = await createVaultDisasterRecoveryBackup(f.options());
  const common = { backupDir: f.backupDir, backupId: backup.backupId, recoverySecret: RECOVERY_SECRET };
  await assert.rejects(verifyRecoveryPackage({ ...common, requiredLedgerHead: 4 }), { code: 'LEDGER_COVERAGE_GAP' });
  await assert.rejects(verifyRecoveryPackage({
    ...common,
    requiredLedgerHead: 4,
    continuationLedger: { entries: [{ sequence: 4, record: { op: 'retire', objectHmac: 'opaque:four' } }] },
  }), { code: 'LEDGER_COVERAGE_GAP' });
  await assert.rejects(verifyRecoveryPackage({
    ...common,
    requiredLedgerHead: 4,
    continuationLedger: { entries: [{ sequence: 3, record: { op: 'retire', objectHmac: 'opaque:three' } }] },
  }), { code: 'LEDGER_COVERAGE_GAP' });
  const continuationLedger = {
    entries: [
      { sequence: 3, record: { op: 'retire', objectHmac: 'opaque:three' } },
      { sequence: 4, record: { op: 'deny', objectHmac: 'opaque:four' } },
    ],
    tombstoneHighWaterMark: 4,
  };
  const verified = await verifyRecoveryPackage({ ...common, requiredLedgerHead: 4, continuationLedger });
  assert.equal(verified.ledgerCheckpoint, 4);
  assert.equal(verified.backupLedgerCheckpoint, 2);
  await assert.rejects(restoreRecoveryPackage({
    ...common,
    requiredLedgerHead: 4,
    continuationLedger,
    destinationDir: path.join(f.root, 'without-replay'),
  }), { code: 'REVOCATION_REPLAY_REQUIRED' });
  let replayed = 0;
  const restored = await restoreRecoveryPackage({
    ...common,
    requiredLedgerHead: 4,
    continuationLedger,
    destinationDir: path.join(f.root, 'with-replay'),
    replayRevocations({ entries }) { replayed = entries.length; },
  });
  assert.equal(replayed, 2);
  assert.equal(restored.ledgerCheckpoint, 4);
  assert.equal((await readJson(path.join(restored.path, 'revocation-ledger.json'))).entries.length, 4);
});

test('P1-112 injectable LocalWriter lease is checked before snapshot upload and commit', async t => {
  const f = await fixture(t);
  const stages = [];
  const commands = [];
  let lost = false;
  const localWriter = {
    async execute(command, work) {
      commands.push(command);
      return work({
        writerId: 'writer:synthetic',
        leaseId: 'lease:7',
        epoch: 7,
        fencingToken: 42,
        assertValid(stage) {
          stages.push(stage);
          return !(lost && stage === 'beforeCommit');
        },
      });
    },
  };
  const operations = f.controller({ localWriter });
  const backup = await operations.backup({ name: 'fenced-one.db' });
  assert.equal(commands[0].effect.write, true);
  assert.equal(backup.manifest.consistency.fenced, true);
  assert.equal(backup.manifest.consistency.writerFence.epoch, 7);
  assert.equal(backup.manifest.consistency.writerFence.fencingToken, 42);
  assert.ok(stages.includes('afterSnapshot'));
  assert.ok(stages.includes('afterObjectUpload'));
  assert.ok(stages.includes('beforeCommit'));
  const firstBackupAt = (await operations.health()).lastBackupAt;
  lost = true;
  await assert.rejects(operations.backup({ name: 'fenced-two.db' }), { code: 'WRITER_FENCE_LOST' });
  assert.equal((await listCommittedBackups({ backupDir: f.backupDir })).length, 1);
  assert.equal((await operations.health()).lastBackupAt, firstBackupAt);
});
