import { link, mkdir, mkdtemp, open, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCallback } from 'node:crypto';
import { loadSqliteDriver } from './sqlite-driver.js';

const { DatabaseSync, backup: sqliteOnlineBackup } = loadSqliteDriver();
import { promisify } from 'node:util';
import { openSqlite } from './sqlite.js';
import { assertBackupLayout } from './storage-policy.ts';

export const VAULT_BACKUP_FORMAT = 'VaultDisasterRecoveryBackup';
export const BACKUP_MANIFEST_SCHEMA_VERSION = 1;
export const RECOVERY_PACKAGE_FORMAT = 'RecoveryPackage';
const OBJECT_MANIFEST_FORMAT = 'ObjectManifest';
const CIPHERTEXT_MAGIC = Buffer.from('AGB1');
const LEDGER_GENESIS = digest('agentos-revocation-ledger-genesis-v1');
const LEDGER_SEGMENT_SIZE = 64;
const scrypt = promisify(scryptCallback);
const KDF = Object.freeze({ name: 'scrypt', N: 16384, r: 8, p: 1, keyLength: 32, maxmem: 64 * 1024 * 1024 });

function backupError(code, message, cause) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code });
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw backupError('INVALID_BACKUP_DATA', 'Non-finite numbers cannot enter a backup manifest');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
    return '{' + keys.map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  throw backupError('INVALID_BACKUP_DATA', 'Unsupported value in backup data');
}

function jsonBytes(value) {
  return Buffer.from(canonical(value) + '\n');
}

function jsonClone(value, label = 'backup data') {
  try {
    const encoded = canonical(value);
    return JSON.parse(encoded);
  } catch (error) {
    if (error?.code === 'INVALID_BACKUP_DATA') throw error;
    throw backupError('INVALID_BACKUP_DATA', 'Invalid ' + label, error);
  }
}

function backupName(value) {
  const name = value ?? 'agentos-' + Date.now() + '.db';
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,120}\.db$/u.test(name) || name === '.' || name === '..') throw backupError('INVALID_BACKUP_NAME', 'Invalid backup filename');
  return name;
}

function safeBackupId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/u.test(value) || value === '.' || value === '..') throw backupError('INVALID_BACKUP_ID', 'Invalid backup id');
  return value;
}

function safeRelativePath(value) {
  if (typeof value !== 'string' || !value || path.isAbsolute(value) || value.split(/[\\/]+/u).includes('..') || /[\u0000-\u001f]/u.test(value)) throw backupError('INVALID_RESTORE_PATH', 'Unsafe restore path');
  return value;
}

async function exists(filePath) {
  try { await stat(filePath); return true; } catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
}

async function syncDirectory(directory) {
  let handle;
  try { handle = await open(directory, 'r'); await handle.sync(); }
  catch (error) { if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM'].includes(error?.code)) throw error; }
  finally { await handle?.close(); }
}

async function writeDurable(filePath, data) {
  const handle = await open(filePath, 'wx', 0o600);
  try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
}

async function publishFile(tempPath, destination) {
  try { await link(tempPath, destination); }
  catch (error) {
    if (error?.code === 'EEXIST') throw backupError('BACKUP_EXISTS', 'Backup object already exists', error);
    throw error;
  }
  await rm(tempPath, { force: true });
  await syncDirectory(path.dirname(destination));
}

function pragmaNumber(db, pragma) {
  const row = db.prepare('PRAGMA ' + pragma).get();
  return Number(Object.values(row ?? {})[0] ?? 0);
}

function inspectRawDatabase(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const integrityRows = db.prepare('PRAGMA integrity_check').all();
    const foreignKeys = db.prepare('PRAGMA foreign_key_check').all();
    const integrity = integrityRows.every(row => row.integrity_check === 'ok') ? 'ok' : integrityRows.map(row => row.integrity_check).join(';');
    return {
      userVersion: pragmaNumber(db, 'user_version'),
      applicationId: pragmaNumber(db, 'application_id'),
      schemaCookie: pragmaNumber(db, 'schema_version'),
      integrity: { ok: integrity === 'ok' && foreignKeys.length === 0, integrity, foreignKeyViolations: foreignKeys.length },
    };
  } finally { db.close(); }
}

async function snapshotSqlite(dbPath, destination) {
  const source = new DatabaseSync(dbPath, { readOnly: true });
  try {
    source.exec('PRAGMA busy_timeout=5000');
    await sqliteOnlineBackup(source, destination);
  } finally { source.close(); }
}

async function snapshotAuthority({ id, dbPath, restorePath }, temporaryDirectory) {
  if (typeof dbPath !== 'string' || !dbPath || dbPath === ':memory:') throw backupError('BACKUP_AUTHORITY_MISSING', id + ' requires a file-backed SQLite database');
  const sourcePath = path.resolve(dbPath);
  await stat(sourcePath);
  const temporaryPath = path.join(temporaryDirectory, id + '.db');
  await snapshotSqlite(sourcePath, temporaryPath);
  const inspected = inspectRawDatabase(temporaryPath);
  if (!inspected.integrity.ok) throw backupError('BACKUP_INTEGRITY_FAILED', id + ' snapshot failed integrity checks');
  const bytes = (await stat(temporaryPath)).size;
  return {
    id,
    role: 'authoritative',
    path: sourcePath,
    restorePath: safeRelativePath(restorePath),
    schemaVersion: inspected.userVersion,
    applicationId: inspected.applicationId,
    schemaCookie: inspected.schemaCookie,
    snapshot: { method: 'sqlite-online-backup', integrity: inspected.integrity },
    bytes,
    temporaryPath,
  };
}

async function captureSyncState(options) {
  let state;
  if (typeof options.syncState === 'function') state = jsonClone(await options.syncState(), 'sync state');
  else if (options.syncState !== undefined) state = jsonClone(options.syncState, 'sync state');
  else if (options.syncStatePath) {
    const parsed = JSON.parse(await readFile(options.syncStatePath, 'utf8'));
    state = jsonClone(parsed, 'sync state');
  } else {
    // ctx_changes is an audit summary, not a synchronization outbox. Never infer
    // a sync cursor from it when no real synchronization state was supplied.
    state = { format: 'ContextSyncState', schemaVersion: 1, status: 'not-configured', cursor: 0, cursors: {} };
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw backupError('INVALID_SYNC_STATE', 'Sync state must be an object');
  return {
    ...state,
    schemaVersion: Number(state.schemaVersion ?? 1),
    status: state.status ?? 'snapshot',
    cursor: state.cursor ?? state.currentCursor ?? state.outboxCheckpoint ?? 0,
    cursors: state.cursors ?? {},
  };
}

function ledgerEntryRecord(raw) {
  if (raw && typeof raw === 'object' && Object.hasOwn(raw, 'record')) return raw.record;
  if (raw && typeof raw === 'object' && Object.hasOwn(raw, 'entry')) return raw.entry;
  if (raw && typeof raw === 'object') {
    const record = { ...raw };
    delete record.sequence;
    delete record.seq;
    delete record.previousHash;
    delete record.hash;
    return record;
  }
  return raw;
}

function createLedger(input = {}, assignedStart = 1) {
  const source = Array.isArray(input) ? { entries: input } : (input ?? {});
  const rawEntries = Array.isArray(source.entries) ? source.entries : [];
  const entries = [];
  let previousHash = LEDGER_GENESIS;
  let expectedSequence = assignedStart;
  for (const raw of rawEntries) {
    const explicit = raw && typeof raw === 'object' ? (raw.sequence ?? raw.seq) : undefined;
    const sequence = explicit === undefined ? expectedSequence : Number(explicit);
    if (!Number.isSafeInteger(sequence) || sequence !== expectedSequence) throw backupError('LEDGER_COVERAGE_GAP', 'RevocationLedger has a missing or reordered interval');
    const record = jsonClone(ledgerEntryRecord(raw), 'ledger entry');
    const hash = digest(canonical({ sequence, previousHash, record }));
    if (raw?.previousHash !== undefined && raw.previousHash !== previousHash) throw backupError('LEDGER_CHAIN_INVALID', 'RevocationLedger previous hash does not match its predecessor');
    if (raw?.hash !== undefined && raw.hash !== hash) throw backupError('LEDGER_CHAIN_INVALID', 'RevocationLedger entry hash is invalid');
    entries.push({ sequence, previousHash, hash, record });
    previousHash = hash;
    expectedSequence++;
  }
  if (assignedStart !== 1 && entries.length) throw backupError('LEDGER_CHAIN_INVALID', 'A complete ledger must start at its genesis interval');
  const head = entries.at(-1)?.sequence ?? 0;
  if (source.checkpoint !== undefined && Number(source.checkpoint) !== head) throw backupError('LEDGER_COVERAGE_GAP', 'RevocationLedger checkpoint is not covered by its entries');
  if (source.head !== undefined && Number(source.head) !== head) throw backupError('LEDGER_COVERAGE_GAP', 'RevocationLedger head is not covered by its entries');
  const segments = [];
  for (let offset = 0; offset < entries.length; offset += LEDGER_SEGMENT_SIZE) {
    const chunk = entries.slice(offset, offset + LEDGER_SEGMENT_SIZE);
    const index = segments.length;
    const segmentPreviousHash = segments.at(-1)?.hash ?? LEDGER_GENESIS;
    const segment = {
      index,
      startSequence: chunk[0].sequence,
      endSequence: chunk.at(-1).sequence,
      previousHash: segmentPreviousHash,
      entryHashes: chunk.map(entry => entry.hash),
    };
    segment.hash = digest(canonical(segment));
    segments.push(segment);
  }
  return {
    format: 'RevocationLedger',
    schemaVersion: 1,
    entries,
    checkpoint: head,
    head,
    coverage: { start: 0, end: head },
    segments,
    tombstoneHighWaterMark: Number(source.tombstoneHighWaterMark ?? head),
  };
}

function verifiedLedger(input) {
  const normalized = createLedger(input);
  if (canonical(normalized) !== canonical(input)) throw backupError('LEDGER_CHAIN_INVALID', 'RevocationLedger checkpoint, segment chain, or coverage is invalid');
  return normalized;
}

function continuationLedger(base, continuation, requiredHead) {
  const required = Number(requiredHead ?? base.head);
  if (!Number.isSafeInteger(required) || required < base.head) throw backupError('INVALID_LEDGER_HEAD', 'Invalid recovery ledger head');
  if (continuation === undefined || continuation === null) {
    if (required > base.head) throw backupError('LEDGER_COVERAGE_GAP', 'No RevocationLedger source covers the requested recovery head');
    return base;
  }
  const source = Array.isArray(continuation) ? { entries: continuation } : continuation;
  const raw = Array.isArray(source.entries) ? source.entries : [];
  const firstSequence = raw[0]?.sequence ?? raw[0]?.seq;
  let combined;
  if (Number(firstSequence) === 1) {
    combined = createLedger({ ...source, entries: raw });
    for (const entry of base.entries) {
      if (combined.entries[entry.sequence - 1]?.hash !== entry.hash) throw backupError('LEDGER_CHAIN_INVALID', 'Continuation ledger replaced the committed backup prefix');
    }
  } else {
    const merged = [...base.entries, ...raw];
    combined = createLedger({ ...source, entries: merged, checkpoint: undefined, head: undefined });
  }
  if (combined.head < required) throw backupError('LEDGER_COVERAGE_GAP', 'RevocationLedger continuation does not cover the requested recovery head');
  return combined;
}

function normalizeSecret(value) {
  if (value === undefined || value === null) return null;
  const secret = Buffer.isBuffer(value) || value instanceof Uint8Array ? Buffer.from(value).toString('base64url') : String(value);
  if (Buffer.byteLength(secret, 'utf8') < 16) throw backupError('WEAK_RECOVERY_SECRET', 'Recovery secret must contain at least 128 bits or 16 UTF-8 bytes');
  return secret;
}

function seal(data, key, aad) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([CIPHERTEXT_MAGIC, iv, cipher.getAuthTag(), ciphertext]);
}

function unseal(blob, key, aad) {
  const data = Buffer.from(blob);
  if (data.length < 32 || !data.subarray(0, 4).equals(CIPHERTEXT_MAGIC)) throw backupError('BACKUP_OBJECT_HASH_MISMATCH', 'Invalid backup ciphertext envelope');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(4, 16));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(data.subarray(16, 32));
    return Buffer.concat([decipher.update(data.subarray(32)), decipher.final()]);
  } catch (error) {
    throw backupError('BACKUP_DECRYPTION_FAILED', 'Backup ciphertext authentication failed', error);
  }
}

function scopeKey(scope) {
  return scope.scopeId + '@' + scope.securityEpoch;
}

function normalizeScopes(configured, entries) {
  const scopes = new Map();
  for (const value of configured ?? [{ scopeId: 'local', securityEpoch: 0 }]) {
    const scope = typeof value === 'string' ? { scopeId: value, securityEpoch: 0 } : value;
    if (typeof scope?.scopeId !== 'string' || !scope.scopeId || !Number.isSafeInteger(Number(scope.securityEpoch ?? 0))) throw backupError('INVALID_KEY_SCOPE', 'Invalid backup key scope');
    const normalized = { scopeId: scope.scopeId, securityEpoch: Number(scope.securityEpoch ?? 0) };
    scopes.set(scopeKey(normalized), normalized);
  }
  for (const entry of entries) {
    const scope = { scopeId: entry.scopeId ?? 'local', securityEpoch: Number(entry.securityEpoch ?? 0) };
    if (!scopes.has(scopeKey(scope))) scopes.set(scopeKey(scope), scope);
  }
  return [...scopes.values()];
}

async function deriveSecretKey(secret, kdf) {
  if (kdf.name !== KDF.name || kdf.N !== KDF.N || kdf.r !== KDF.r || kdf.p !== KDF.p || kdf.keyLength !== KDF.keyLength) throw backupError('UNSUPPORTED_RECOVERY_KDF', 'Unsupported recovery KDF parameters');
  return Buffer.from(await scrypt(secret, Buffer.from(kdf.salt, 'base64url'), KDF.keyLength, { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: KDF.maxmem }));
}

async function createKeyHierarchy(secret, scopes, backupId) {
  const kdf = { name: KDF.name, N: KDF.N, r: KDF.r, p: KDF.p, keyLength: KDF.keyLength, salt: randomBytes(16).toString('base64url') };
  const secretKey = await deriveSecretKey(secret, kdf);
  const keys = new Map();
  const publicScopes = [];
  for (const scope of scopes) {
    const kek = randomBytes(32);
    const dek = randomBytes(32);
    const id = scopeKey(scope);
    publicScopes.push({
      scopeId: scope.scopeId,
      securityEpoch: scope.securityEpoch,
      wrappedKek: seal(kek, secretKey, 'agentos-backup-kek-v1|' + backupId + '|' + id).toString('base64url'),
      wrappedDek: seal(dek, kek, 'agentos-backup-dek-v1|' + backupId + '|' + id).toString('base64url'),
    });
    keys.set(id, { dek });
  }
  secretKey.fill(0);
  return { keys, public: { format: 'BackupKeyWrappings', schemaVersion: 1, kdf, scopes: publicScopes } };
}

async function unwrapKeyHierarchy(secret, backupId, wrapping) {
  if (!secret) throw backupError('RECOVERY_SECRET_REQUIRED', 'Offline recovery requires the recovery secret; there is no bypass');
  try {
    const secretKey = await deriveSecretKey(secret, wrapping.kdf);
    const keys = new Map();
    for (const scope of wrapping.scopes ?? []) {
      const id = scopeKey(scope);
      const kek = unseal(Buffer.from(scope.wrappedKek, 'base64url'), secretKey, 'agentos-backup-kek-v1|' + backupId + '|' + id);
      const dek = unseal(Buffer.from(scope.wrappedDek, 'base64url'), kek, 'agentos-backup-dek-v1|' + backupId + '|' + id);
      kek.fill(0);
      keys.set(id, { dek });
    }
    secretKey.fill(0);
    if (!keys.size) throw new Error('empty key hierarchy');
    return keys;
  } catch (error) {
    if (error?.code === 'UNSUPPORTED_RECOVERY_KDF') throw error;
    throw backupError('RECOVERY_SECRET_INVALID', 'Recovery secret or key wrapping is invalid', error);
  }
}

function objectAad(backupId, entry) {
  return ['agentos-backup-object-v1', backupId, entry.id, entry.hash, entry.scopeId, entry.securityEpoch].join('|');
}

async function readExternalObject(entry) {
  if (entry.data !== undefined) return Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
  if (entry.path) return readFile(entry.path);
  if (typeof entry.read === 'function') return Buffer.from(await entry.read());
  throw backupError('BACKUP_OBJECT_MISSING', 'CAS source object has no readable content: ' + entry.id);
}

async function putCasObject({ casDir, objectStore, backupId, hash, data, contentHash }) {
  if (objectStore) {
    if (typeof objectStore.put !== 'function' || typeof objectStore.get !== 'function') throw backupError('OBJECT_STORE_READBACK_REQUIRED', 'Object store must support put and read-back get');
    await objectStore.put({ backupId, hash, data, contentHash });
    const uploaded = await objectStore.get(hash);
    const readback = Buffer.from(uploaded?.data ?? uploaded);
    if (!readback.equals(data)) throw backupError('BACKUP_OBJECT_HASH_MISMATCH', 'Uploaded object read-back differs');
    return;
  }
  await mkdir(casDir, { recursive: true, mode: 0o700 });
  const destination = path.join(casDir, hash);
  if (await exists(destination)) {
    const readback = await readFile(destination);
    if (!readback.equals(data)) throw backupError('BACKUP_OBJECT_HASH_MISMATCH', 'Existing CAS object is not content addressed');
    return;
  }
  const temporary = path.join(casDir, '.upload-' + randomBytes(12).toString('hex'));
  await writeDurable(temporary, data);
  await publishFile(temporary, destination);
  const readback = await readFile(destination);
  if (!readback.equals(data)) throw backupError('BACKUP_OBJECT_HASH_MISMATCH', 'Uploaded CAS object read-back differs');
}

async function getCasObject({ casDir, objectStore, hash }) {
  try {
    const value = objectStore ? await objectStore.get(hash) : await readFile(path.join(casDir, hash));
    return Buffer.from(value?.data ?? value);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'NOT_FOUND') throw backupError('BACKUP_OBJECT_MISSING', 'Committed backup object is missing: ' + hash, error);
    throw error;
  }
}

function fenceMetadata(lease) {
  if (!lease || typeof lease !== 'object') return null;
  const result = {};
  for (const key of ['writerId', 'leaseId', 'epoch', 'fencingToken', 'incarnation']) {
    if (['string', 'number'].includes(typeof lease[key])) result[key] = lease[key];
  }
  return result;
}

async function assertFence(localWriter, lease, stage) {
  if (!localWriter) return;
  if (lease?.valid === false || lease?.expired === true || lease?.released === true) throw backupError('WRITER_FENCE_LOST', 'Backup writer lease is no longer valid at ' + stage);
  const checks = [
    typeof lease?.assertValid === 'function' ? () => lease.assertValid(stage) : null,
    typeof lease?.validate === 'function' ? () => lease.validate(stage) : null,
    typeof localWriter.assertLease === 'function' ? () => localWriter.assertLease(lease, stage) : null,
    typeof localWriter.assertFence === 'function' ? () => localWriter.assertFence(lease, stage) : null,
  ];
  for (const check of checks) {
    if (!check) continue;
    const valid = await check();
    if (valid === false) throw backupError('WRITER_FENCE_LOST', 'Backup writer fence was lost at ' + stage);
  }
}

async function withWriter(localWriter, leaseInput, work) {
  if (!localWriter) return work(null, async () => {});
  // A real LocalWriter owns a closed command registry. Run the complete backup
  // as the prepare phase of its controlled backup command, then commit only the
  // command receipt. This keeps the writer lease and shared FIFO held across
  // every snapshot/upload/commit fence without exposing SQL or write callbacks.
  if (typeof localWriter.start === 'function' && typeof localWriter.runAsync === 'function' && typeof localWriter.assertLease === 'function') {
    let completed;
    const receipt = await localWriter.start({
      command: {
        type: 'backup.create',
        format: VAULT_BACKUP_FORMAT,
        outbox: false,
        effect: { write: true, backup: VAULT_BACKUP_FORMAT, reads: ['sqlite', 'cas', 'sync-state', 'revocation-ledger'], writes: ['encrypted-backup'] },
        payload: { operation: 'VaultDisasterRecoveryBackup', lease: leaseInput },
      },
      syncOnly: false,
      async: true,
      registration: {
        prepare: async ({ context }) => {
          const lease = {
            writerId: context.writerId,
            leaseId: context.writerId + ':' + context.epoch,
            epoch: context.epoch,
            fencingToken: context.epoch,
            incarnation: context.incarnationId,
            incarnationId: context.incarnationId,
            generation: context.generation,
          };
          completed = await work(lease, stage => assertFence(localWriter, lease, stage));
          // The command audit is deliberately a summary: a generated recovery
          // secret is returned to the user, never persisted in writer receipts.
          return {
            format: completed.format,
            committed: completed.committed,
            backupId: completed.backupId,
            createdAt: completed.createdAt,
            manifestHash: completed.manifestHash,
            generatedRecoverySecret: completed.generatedRecoverySecret,
            recoverySecretPersistence: completed.recoverySecretPersistence,
          };
        },
        commit: ({ prepared }) => prepared,
      },
    });
    return completed ?? receipt;
  }
  if (typeof localWriter.acquireLease === 'function') {
    const lease = await localWriter.acquireLease({ operation: 'VaultDisasterRecoveryBackup', ...leaseInput });
    try {
      return await work(lease, stage => assertFence(localWriter, lease, stage));
    } finally {
      if (typeof lease?.release === 'function') await lease.release();
      else if (typeof localWriter.releaseLease === 'function') await localWriter.releaseLease(lease);
    }
  }
  if (typeof localWriter.execute !== 'function') throw backupError('LOCAL_WRITER_REQUIRED', 'LocalWriter must provide execute or acquireLease for disaster recovery backup');
  const command = {
    type: 'context.backup',
    format: VAULT_BACKUP_FORMAT,
    effect: { write: true, reads: ['sqlite', 'cas', 'sync-state', 'revocation-ledger'], writes: ['encrypted-backup'] },
    lease: leaseInput ?? { writerId: 'agentos-backup' },
  };
  return localWriter.execute(command, async suppliedLease => {
    const lease = suppliedLease ?? command.lease;
    return work(lease, stage => assertFence(localWriter, lease, stage));
  });
}

async function invokeHook(hooks, name, payload) {
  const hook = hooks?.[name] ?? (typeof hooks?.onStage === 'function' ? hooks.onStage : null);
  if (!hook) return;
  if (hook === hooks?.onStage) await hook(name, payload);
  else await hook(payload);
}

async function derivedVectorMetadata(options) {
  const vectorPath = path.resolve(options.vectorDbPath ?? options.dbPath + '.vectors');
  const generation = typeof options.vectorIndex?.generation === 'function' ? await options.vectorIndex.generation() : options.vectorIndex?.generation;
  return {
    id: 'vectors',
    role: 'derived-index',
    path: vectorPath,
    restorePath: path.basename(vectorPath),
    rebuildable: true,
    authoritative: false,
    included: false,
    generation: generation ?? options.derivedIndexGenerations?.vectors ?? 0,
    rebuildFrom: ['context', 'knowledge'],
  };
}

export async function checkDatabaseIntegrity(dbPath) {
  if (dbPath === ':memory:') return { ok: true, integrity: 'memory', foreignKeyViolations: 0 };
  const db = new DatabaseSync(dbPath, { readOnly: true, enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false, allowExtension: false });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get();
    const foreignKeys = db.prepare('PRAGMA foreign_key_check').all();
    return { ok: integrity?.integrity_check === 'ok' && foreignKeys.length === 0, integrity: integrity?.integrity_check ?? 'unknown', foreignKeyViolations: foreignKeys.length };
  } finally { db.close(); }
}

/** Legacy single-file backup API. It intentionally returns a directly usable SQLite path. */
export async function backupDatabase({ dbPath, backupDir, name }) {
  if (dbPath === ':memory:') return { disabled: true, reason: 'in-memory database has no file backup' };
  const filename = backupName(name);
  const directory = path.resolve(backupDir);
  const destination = path.resolve(directory, filename);
  if (destination !== path.join(directory, filename) || !destination.startsWith(directory + path.sep)) throw backupError('BACKUP_PATH_OUTSIDE_ROOT', 'Backup path is outside backup directory');
  await stat(dbPath);
  await mkdir(directory, { recursive: true });
  const temporary = path.join(directory, '.snapshot-' + randomBytes(12).toString('hex'));
  try {
    await snapshotSqlite(dbPath, temporary);
    const integrity = await checkDatabaseIntegrity(temporary);
    if (!integrity.ok) throw backupError('BACKUP_INTEGRITY_FAILED', 'Backup integrity check failed');
    await publishFile(temporary, destination);
    const info = await stat(destination);
    return { path: destination, bytes: info.size, createdAt: Date.now(), integrity };
  } finally { await rm(temporary, { force: true }); }
}

export async function createVaultDisasterRecoveryBackup(options) {
  const legacyOptional = options?.legacyOptional === true || (Array.isArray(options?.optionalAuthorities) && options.optionalAuthorities.includes('legacy'));
  if (!options?.dbPath || !options?.knowledgeDbPath || (!options?.legacyDbPath && !legacyOptional)) throw backupError('BACKUP_AUTHORITIES_REQUIRED', 'Full recovery requires context and knowledge SQLite authorities; legacy may be explicitly optional');
  if (options?.coordinator && !options?.localWriter) throw backupError('LOCAL_WRITER_REQUIRED', 'A coordinated disaster recovery backup requires the authoritative context LocalWriter');
  const backupDirectory = path.resolve(options.backupDir);
  assertBackupLayout({ backupDir: backupDirectory, stagingDir: options.stagingDir ?? os.tmpdir() });
  const recoveryDirectory = path.resolve(options.recoveryDir ?? path.join(backupDirectory, 'recovery'));
  const casDirectory = path.resolve(options.casDir ?? path.join(backupDirectory, 'cas'));
  const baseName = backupName(options.name).replace(/\.db$/u, '');
  const backupId = safeBackupId(options.backupId ?? baseName + '-' + Date.now() + '-' + randomBytes(5).toString('hex'));
  return withWriter(options.localWriter, options.lease, async (lease, assertStage) => withBackupTemporaryDirectory(async temporaryDirectory => {
    await assertStage('prepare');
    const authorityInputs = [
      { id: 'context', dbPath: options.dbPath, restorePath: 'context.db' },
      { id: 'knowledge', dbPath: options.knowledgeDbPath, restorePath: 'dsh-knowledge.db' },
      { id: 'legacy', dbPath: options.legacyDbPath, restorePath: 'memory/store.db' },
    ];
    const snapshots = [];
    const missingAuthorities = [];
    for (const input of authorityInputs) {
      const optional = input.id === 'legacy' && legacyOptional;
      if (!input.dbPath && optional) {
        missingAuthorities.push({ id: input.id, role: 'authoritative', path: null, restorePath: input.restorePath, optional: true, included: false, reason: 'not-installed' });
        continue;
      }
      try {
        snapshots.push(await snapshotAuthority(input, temporaryDirectory));
      } catch (error) {
        if (optional && error?.code === 'ENOENT') {
          missingAuthorities.push({ id: input.id, role: 'authoritative', path: path.resolve(input.dbPath), restorePath: input.restorePath, optional: true, included: false, reason: 'not-installed' });
          continue;
        }
        if (error?.code === 'ENOENT') throw backupError('BACKUP_AUTHORITY_MISSING', input.id + ' SQLite authority is missing', error);
        throw error;
      }
    }
    const syncState = await captureSyncState(options);
    const ledgerInput = typeof options.revocationLedger === 'function' ? await options.revocationLedger() : (options.revocationLedger ?? []);
    const ledger = createLedger(ledgerInput);
    const vectors = await derivedVectorMetadata(options);
    const configuredCommitPoints = typeof options.commitPoints === 'function' ? await options.commitPoints() : (options.commitPoints ?? {});
    const commitPoints = {
      context: Number(configuredCommitPoints.context ?? options.localWriter?.getCommitGeneration?.() ?? lease?.generation ?? 0),
      knowledge: Number(configuredCommitPoints.knowledge ?? options.knowledgeLocalWriter?.getCommitGeneration?.() ?? 0),
      vectors: Number(configuredCommitPoints.vectors ?? vectors.generation ?? 0),
    };
    await invokeHook(options.hooks, 'afterSnapshot', { backupId, snapshots: snapshots.map(({ temporaryPath, ...row }) => row), ledgerCheckpoint: ledger.checkpoint });
    await assertStage('afterSnapshot');

    const sourceEntries = [
      ...snapshots.map(snapshot => ({ id: 'sqlite:' + snapshot.id, kind: 'sqlite', authorityId: snapshot.id, path: snapshot.temporaryPath, scopeId: options.securityScopes?.[0]?.scopeId })),
      { id: 'sync-state', kind: 'sync-state', data: jsonBytes(syncState), scopeId: options.securityScopes?.[0]?.scopeId },
    ];
    const suppliedObjects = typeof options.casObjects === 'function' ? await options.casObjects({ backupId, snapshots: snapshots.map(({ temporaryPath, ...row }) => row), syncState, ledgerCheckpoint: ledger.checkpoint }) : (options.casObjects ?? options.objects ?? []);
    for (const entry of suppliedObjects) sourceEntries.push({ ...entry, id: String(entry.id), kind: entry.kind ?? 'cas' });
    const ids = new Set();
    for (const entry of sourceEntries) {
      if (!entry.id || ids.has(entry.id)) throw backupError('INVALID_OBJECT_MANIFEST', 'Duplicate or empty backup object id: ' + entry.id);
      ids.add(entry.id);
    }
    const scopes = normalizeScopes(options.securityScopes, sourceEntries);
    const scopeDefault = scopes[0];
    const generatedSecret = normalizeSecret(options.recoverySecret) === null || options.generatedRecoverySecret === true;
    const recoverySecret = normalizeSecret(options.recoverySecret) ?? randomBytes(32).toString('base64url');
    const hierarchy = await createKeyHierarchy(recoverySecret, scopes, backupId);
    try {
    const objectRows = [];
    for (const source of sourceEntries) {
        const plaintext = await readExternalObject(source);
        if (source.hash !== undefined && digest(plaintext) !== source.hash) throw backupError('BACKUP_OBJECT_HASH_MISMATCH', 'Source CAS object hash differs: ' + source.id);
        const scope = { scopeId: source.scopeId ?? scopeDefault.scopeId, securityEpoch: Number(source.securityEpoch ?? scopeDefault.securityEpoch) };
        const key = hierarchy.keys.get(scopeKey(scope))?.dek;
        if (!key) throw backupError('INVALID_KEY_SCOPE', 'No backup DEK for object scope');
        const row = {
          id: source.id,
          kind: source.kind,
          authorityId: source.authorityId,
          hash: digest(plaintext),
          bytes: plaintext.length,
          scopeId: scope.scopeId,
          securityEpoch: scope.securityEpoch,
          ...(source.restorePath === undefined ? {} : { restorePath: safeRelativePath(source.restorePath) }),
        };
        const encrypted = seal(plaintext, key, objectAad(backupId, row));
        row.encryptedHash = digest(encrypted);
        row.encryptedBytes = encrypted.length;
        row.algorithm = 'aes-256-gcm';
        await putCasObject({ casDir: casDirectory, objectStore: options.objectStore, backupId, hash: row.encryptedHash, data: encrypted, contentHash: row.hash });
        objectRows.push(row);
        await invokeHook(options.hooks, 'afterObjectUpload', { backupId, object: { ...row }, remaining: sourceEntries.length - objectRows.length });
        await assertStage('afterObjectUpload');
    }

    const objectCore = { format: OBJECT_MANIFEST_FORMAT, schemaVersion: 1, backupId, objects: objectRows };
    const objectManifest = { ...objectCore, manifestHash: digest(canonical(objectCore)) };
    const objectById = new Map(objectRows.map(row => [row.id, row]));
    const createdAt = Date.now();
    const recoveryPackagePath = path.join(recoveryDirectory, backupId + '.json');
    const authorities = snapshots.map(snapshot => {
      const object = objectById.get('sqlite:' + snapshot.id);
      return {
        id: snapshot.id,
        role: snapshot.role,
        path: snapshot.path,
        restorePath: snapshot.restorePath,
        schemaVersion: snapshot.schemaVersion,
        applicationId: snapshot.applicationId,
        schemaCookie: snapshot.schemaCookie,
        bytes: snapshot.bytes,
        objectHash: object.hash,
        encryptedHash: object.encryptedHash,
        snapshot: snapshot.snapshot,
      };
    });
    const syncObject = objectById.get('sync-state');
    const manifest = {
      format: VAULT_BACKUP_FORMAT,
      manifestType: 'BackupManifest',
      schemaVersion: BACKUP_MANIFEST_SCHEMA_VERSION,
      backupId,
      createdAt,
      committedAt: createdAt,
      committed: true,
      consistency: { fenced: Boolean(options.localWriter), writerFence: fenceMetadata(lease), snapshotMethod: 'sqlite-online-backup', commitPoint: 'BackupManifest atomic directory rename', commitPoints },
      authorities,
      missingAuthorities,
      databaseVersions: Object.fromEntries(authorities.map(row => [row.id, { schemaVersion: row.schemaVersion, applicationId: row.applicationId, schemaCookie: row.schemaCookie, objectHash: row.objectHash }])),
      derived: [vectors, ...Object.entries(options.derivedIndexGenerations ?? {}).filter(([id]) => id !== 'vectors').map(([id, generation]) => ({ id, role: 'derived-index', rebuildable: true, authoritative: false, included: false, generation, rebuildFrom: ['context', 'knowledge'] }))],
      derivedIndexGenerations: { vectors: vectors.generation, ...(options.derivedIndexGenerations ?? {}) },
      objectManifest,
      objectManifestHash: objectManifest.manifestHash,
      syncState: { objectId: syncObject.id, objectHash: syncObject.hash, schemaVersion: syncState.schemaVersion, status: syncState.status, cursor: syncState.cursor, cursors: syncState.cursors },
      syncCursor: syncState.cursor,
      ledgerCheckpoint: ledger.checkpoint,
      ledgerCoverage: ledger.coverage,
      ledgerSegments: ledger.segments,
      ledgerHash: digest(canonical(ledger)),
      revocationLedger: ledger,
      tombstoneHighWaterMark: ledger.tombstoneHighWaterMark,
      keyWrappings: hierarchy.public.scopes.map(scope => ({ scopeId: scope.scopeId, securityEpoch: scope.securityEpoch, recoveryPackage: backupId + '.json' })),
      recoveryPrerequisites: {
        required: ['committed BackupManifest', 'RecoveryPackage', 'recovery secret', 'all ObjectManifest objects', 'continuous RevocationLedger'],
        syncStateObjectHash: syncObject.hash,
        identityRecovery: 'RecoveryPackage.identityRecovery',
        retrievalAuthorities: authorities.map(row => row.id),
        machinePathMapping: true,
      },
      recoveryPackage: { format: RECOVERY_PACKAGE_FORMAT, fileName: backupId + '.json', directory: recoveryDirectory },
    };
    let manifestHash = digest(canonical(manifest));
    const prerequisites = jsonClone(typeof options.recoveryPrerequisites === 'function' ? await options.recoveryPrerequisites() : options.recoveryPrerequisites ?? {
      identityRoot: { format: 'LocalRecoveryIdentity', schemaVersion: 1, secret: randomBytes(32).toString('base64url'), origin: 'generated-for-local-backup' },
      rosterEpoch: 0,
      roster: { epoch: 0, devices: [] },
    }, 'recovery prerequisites');
    const identityScope = scopes[0];
    const identityPlaintext = jsonBytes(prerequisites);
    const identityCiphertext = seal(identityPlaintext, hierarchy.keys.get(scopeKey(identityScope)).dek, 'agentos-identity-recovery-v1|' + backupId);
    const recoveryPackage = {
      format: RECOVERY_PACKAGE_FORMAT,
      schemaVersion: 1,
      backupId,
      backupManifestHash: manifestHash,
      objectManifestHash: objectManifest.manifestHash,
      ledgerCheckpoint: ledger.checkpoint,
      ledgerCoverage: ledger.coverage,
      ledgerSegments: ledger.segments,
      ledgerHash: manifest.ledgerHash,
      revocationLedger: ledger,
      tombstoneHighWaterMark: ledger.tombstoneHighWaterMark,
      syncCursor: syncState.cursor,
      derivedIndexGenerations: manifest.derivedIndexGenerations,
      keyWrappings: hierarchy.public,
      identityRecovery: {
        algorithm: 'aes-256-gcm',
        scopeId: identityScope.scopeId,
        securityEpoch: identityScope.securityEpoch,
        hash: digest(identityPlaintext),
        ciphertext: identityCiphertext.toString('base64url'),
      },
      objectRestorePaths: Object.fromEntries(objectRows.filter(row => row.restorePath !== undefined).map(row => [row.id, row.restorePath])),
      restoreLayout: {
        context: 'context.db',
        knowledge: 'dsh-knowledge.db',
        legacy: 'memory/store.db',
        syncState: 'sync-state.json',
        revocationLedger: 'revocation-ledger.json',
        derivedIndexes: 'derived-indexes.json',
        identity: 'recovery/identity.json',
      },
      manifestSummary: { backupId, createdAt, manifestHash, authorities: Object.fromEntries(authorities.map(row => [row.id, row.objectHash])), missingAuthorities: missingAuthorities.map(row => row.id), objectManifestHash: objectManifest.manifestHash, syncCursor: syncState.cursor },
    };
    const packageCore = jsonClone(recoveryPackage);
    delete packageCore.backupManifestHash;
    delete packageCore.manifestSummary.manifestHash;
    manifest.recoveryPackage.contentHash = digest(canonical(packageCore));
    manifestHash = digest(canonical(manifest));
    recoveryPackage.backupManifestHash = manifestHash;
    recoveryPackage.manifestSummary.manifestHash = manifestHash;
    // The package is an immutable prerequisite. An orphan package is harmless: only
    // the subsequent atomic BackupManifest directory rename creates a commit point.
    await mkdir(recoveryDirectory, { recursive: true, mode: 0o700 });
    const packageTemporary = path.join(recoveryDirectory, '.package-' + randomBytes(12).toString('hex'));
    await writeDurable(packageTemporary, jsonBytes(recoveryPackage));
    await publishFile(packageTemporary, recoveryPackagePath);
    const packageReadback = JSON.parse(await readFile(recoveryPackagePath, 'utf8'));
    if (canonical(packageReadback) !== canonical(recoveryPackage)) throw backupError('RECOVERY_PACKAGE_HASH_MISMATCH', 'RecoveryPackage read-back differs');
    await invokeHook(options.hooks, 'beforeCommit', { backupId, manifestHash, recoveryPackagePath });
    await assertStage('beforeCommit');

    const committedRoot = path.join(backupDirectory, 'committed');
    const stagingCommit = path.join(committedRoot, '.prepare-' + backupId);
    const finalCommit = path.join(committedRoot, backupId);
    await mkdir(committedRoot, { recursive: true, mode: 0o700 });
    await rm(stagingCommit, { recursive: true, force: true });
    await mkdir(stagingCommit, { mode: 0o700 });
    await writeDurable(path.join(stagingCommit, 'ObjectManifest.json'), jsonBytes(objectManifest));
    await writeDurable(path.join(stagingCommit, 'BackupManifest.json'), jsonBytes(manifest));
    await syncDirectory(stagingCommit);
    if (await exists(finalCommit)) throw backupError('BACKUP_EXISTS', 'Committed backup id already exists');
    await rename(stagingCommit, finalCommit);
    await syncDirectory(committedRoot);
    const result = {
      format: VAULT_BACKUP_FORMAT,
      committed: true,
      backupId,
      createdAt,
      manifest,
      recoveryPackage,
      objectManifest,
      manifestHash,
      manifestPath: path.join(finalCommit, 'BackupManifest.json'),
      objectManifestPath: path.join(finalCommit, 'ObjectManifest.json'),
      recoveryPackagePath,
      recoverySecret,
      generatedRecoverySecret: generatedSecret,
      recoverySecretPersistence: generatedSecret ? 'user-save-required' : 'user-supplied',
      path: path.join(finalCommit, 'BackupManifest.json'),
      bytes: (await stat(path.join(finalCommit, 'BackupManifest.json'))).size,
      integrity: { ok: true, integrity: 'ok', foreignKeyViolations: 0 },
    };
    await invokeHook(options.hooks, 'afterCommit', result);
    return result;
    } finally {
      for (const key of hierarchy.keys.values()) key.dek.fill(0);
    }
  }));
}

async function withBackupTemporaryDirectory(work) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agentos-backup-v1-'));
  try { return await work(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

async function readJson(filePath, code) {
  try { return JSON.parse(await readFile(filePath, 'utf8')); }
  catch (error) {
    if (error?.code === 'ENOENT') throw backupError(code, 'Required committed backup file is missing: ' + path.basename(filePath), error);
    throw backupError(code, 'Invalid committed backup JSON: ' + path.basename(filePath), error);
  }
}

async function loadCommittedBackup(options) {
  const manifestPath = path.resolve(options.manifestPath ?? path.join(options.backupDir, 'committed', safeBackupId(options.backupId), 'BackupManifest.json'));
  const backupId = safeBackupId(options.backupId ?? path.basename(path.dirname(manifestPath)));
  const backupDirectory = path.resolve(options.backupDir ?? path.dirname(path.dirname(path.dirname(manifestPath))));
  const manifest = await readJson(manifestPath, 'BACKUP_NOT_COMMITTED');
  if (manifest.format !== VAULT_BACKUP_FORMAT || manifest.manifestType !== 'BackupManifest' || manifest.schemaVersion !== BACKUP_MANIFEST_SCHEMA_VERSION || manifest.backupId !== backupId || manifest.committed !== true) throw backupError('BACKUP_NOT_COMMITTED', 'BackupManifest is not a supported committed recovery point');
  const objectManifest = await readJson(path.join(path.dirname(manifestPath), 'ObjectManifest.json'), 'OBJECT_MANIFEST_MISSING');
  const recoveryPackagePath = options.recoveryPackagePath
    ? path.resolve(options.recoveryPackagePath)
    : path.resolve(options.recoveryDir ?? manifest.recoveryPackage?.directory ?? path.join(backupDirectory, 'recovery'), manifest.recoveryPackage?.fileName ?? backupId + '.json');
  const recoveryPackage = await readJson(recoveryPackagePath, 'RECOVERY_PACKAGE_MISSING');
  if (recoveryPackage.format !== RECOVERY_PACKAGE_FORMAT || recoveryPackage.backupId !== backupId || recoveryPackage.schemaVersion !== 1) throw backupError('RECOVERY_PACKAGE_INVALID', 'Unsupported RecoveryPackage');
  if (recoveryPackage.backupManifestHash !== digest(canonical(manifest))) throw backupError('BACKUP_MANIFEST_HASH_MISMATCH', 'RecoveryPackage does not bind this BackupManifest');
  const packageCore = jsonClone(recoveryPackage);
  delete packageCore.backupManifestHash;
  delete packageCore.manifestSummary?.manifestHash;
  if (manifest.recoveryPackage?.contentHash !== digest(canonical(packageCore))) throw backupError('RECOVERY_PACKAGE_HASH_MISMATCH', 'RecoveryPackage content hash is invalid');
  const core = { ...objectManifest };
  delete core.manifestHash;
  if (objectManifest.format !== OBJECT_MANIFEST_FORMAT || objectManifest.schemaVersion !== 1 || objectManifest.backupId !== backupId || objectManifest.manifestHash !== digest(canonical(core))) throw backupError('OBJECT_MANIFEST_HASH_MISMATCH', 'ObjectManifest hash is invalid');
  if (canonical(objectManifest) !== canonical(manifest.objectManifest) || manifest.objectManifestHash !== objectManifest.manifestHash || recoveryPackage.objectManifestHash !== objectManifest.manifestHash) throw backupError('OBJECT_MANIFEST_HASH_MISMATCH', 'BackupManifest and ObjectManifest do not match');
  return {
    backupId,
    backupDirectory,
    casDirectory: path.resolve(options.casDir ?? path.join(backupDirectory, 'cas')),
    manifest,
    objectManifest,
    recoveryPackage,
    recoveryPackagePath,
    manifestPath,
  };
}

function verifyManifestLedger(loaded) {
  const { manifest, recoveryPackage } = loaded;
  const ledger = verifiedLedger(manifest.revocationLedger);
  if (canonical(recoveryPackage.revocationLedger) !== canonical(ledger)) throw backupError('RECOVERY_PACKAGE_LEDGER_MISMATCH', 'RecoveryPackage RevocationLedger differs from the committed manifest');
  if (manifest.ledgerHash !== digest(canonical(ledger)) || recoveryPackage.ledgerHash !== manifest.ledgerHash) throw backupError('LEDGER_CHAIN_INVALID', 'RevocationLedger hash is invalid');
  if (manifest.ledgerCheckpoint !== ledger.checkpoint || recoveryPackage.ledgerCheckpoint !== ledger.checkpoint || manifest.tombstoneHighWaterMark !== ledger.tombstoneHighWaterMark) throw backupError('LEDGER_CHAIN_INVALID', 'RevocationLedger checkpoint or tombstone high water mark is invalid');
  if (canonical(manifest.ledgerCoverage) !== canonical(ledger.coverage) || canonical(recoveryPackage.ledgerCoverage) !== canonical(ledger.coverage) || canonical(manifest.ledgerSegments) !== canonical(ledger.segments) || canonical(recoveryPackage.ledgerSegments) !== canonical(ledger.segments)) throw backupError('LEDGER_COVERAGE_GAP', 'RevocationLedger coverage or segment chain is incomplete');
  return ledger;
}

async function decryptCommittedBackup(loaded, options) {
  const ledger = verifyManifestLedger(loaded);
  const requiredHead = options.requiredLedgerHead ?? options.requiredLedgerCheckpoint ?? options.currentLedgerHead ?? options.recoveryAsOf;
  const recoveredLedger = continuationLedger(ledger, options.continuationLedger ?? options.currentLedger, requiredHead);
  const secret = normalizeSecret(options.recoverySecret);
  if (!secret) throw backupError('RECOVERY_SECRET_REQUIRED', 'Offline recovery requires the recovery secret; there is no bypass');
  const keys = await unwrapKeyHierarchy(secret, loaded.backupId, loaded.recoveryPackage.keyWrappings);
  const decrypted = new Map();
  try {
    for (const entry of loaded.objectManifest.objects) {
      if (!/^[a-f0-9]{64}$/u.test(entry.encryptedHash) || !/^[a-f0-9]{64}$/u.test(entry.hash)) throw backupError('BACKUP_OBJECT_HASH_MISMATCH', 'ObjectManifest contains an invalid hash');
      const encrypted = await getCasObject({ casDir: loaded.casDirectory, objectStore: options.objectStore, hash: entry.encryptedHash });
      if (digest(encrypted) !== entry.encryptedHash || encrypted.length !== entry.encryptedBytes) throw backupError('BACKUP_OBJECT_HASH_MISMATCH', 'Encrypted backup object hash or size differs: ' + entry.id);
      const scope = { scopeId: entry.scopeId, securityEpoch: entry.securityEpoch };
      const key = keys.get(scopeKey(scope))?.dek;
      if (!key) throw backupError('RECOVERY_PACKAGE_INVALID', 'No wrapped DEK covers object ' + entry.id);
      const plaintext = unseal(encrypted, key, objectAad(loaded.backupId, entry));
      if (digest(plaintext) !== entry.hash || plaintext.length !== entry.bytes) throw backupError('BACKUP_OBJECT_HASH_MISMATCH', 'Plaintext backup object hash or size differs: ' + entry.id);
      decrypted.set(entry.id, plaintext);
    }
    for (const authority of loaded.manifest.authorities ?? []) {
      const data = decrypted.get('sqlite:' + authority.id);
      if (!data || authority.objectHash !== digest(data)) throw backupError('BACKUP_OBJECT_MISSING', 'Authority snapshot is absent from ObjectManifest: ' + authority.id);
    }
    if (!decrypted.has('sync-state')) throw backupError('BACKUP_OBJECT_MISSING', 'Synchronization state is absent from ObjectManifest');
    const identity = loaded.recoveryPackage.identityRecovery;
    const identityKey = keys.get(scopeKey(identity))?.dek;
    if (!identityKey) throw backupError('RECOVERY_PACKAGE_INVALID', 'Identity recovery has no wrapped DEK');
    const identityPlaintext = unseal(Buffer.from(identity.ciphertext, 'base64url'), identityKey, 'agentos-identity-recovery-v1|' + loaded.backupId);
    if (digest(identityPlaintext) !== identity.hash) throw backupError('RECOVERY_PACKAGE_HASH_MISMATCH', 'Encrypted identity recovery material is invalid');
    const prerequisites = JSON.parse(identityPlaintext.toString('utf8'));
    return { decrypted, prerequisites, recoveredLedger, baseLedger: ledger };
  } finally {
    for (const key of keys.values()) key.dek.fill(0);
  }
}

async function verifySqliteSnapshots(decrypted, manifest) {
  await withBackupTemporaryDirectory(async directory => {
    for (const authority of manifest.authorities) {
      const filePath = path.join(directory, authority.id + '.db');
      await writeFile(filePath, decrypted.get('sqlite:' + authority.id), { mode: 0o600 });
      const inspected = inspectRawDatabase(filePath);
      if (!inspected.integrity.ok || inspected.userVersion !== authority.schemaVersion || inspected.applicationId !== authority.applicationId || inspected.schemaCookie !== authority.schemaCookie) throw backupError('BACKUP_INTEGRITY_FAILED', 'Recovered SQLite authority failed integrity or version validation: ' + authority.id);
    }
  });
}

export async function verifyRecoveryPackage(options) {
  const loaded = await loadCommittedBackup(options);
  const { decrypted, recoveredLedger } = await decryptCommittedBackup(loaded, options);
  await verifySqliteSnapshots(decrypted, loaded.manifest);
  return {
    ok: true,
    committed: true,
    backupId: loaded.backupId,
    manifestHash: loaded.recoveryPackage.backupManifestHash,
    objectManifestHash: loaded.objectManifest.manifestHash,
    ledgerCheckpoint: recoveredLedger.checkpoint,
    backupLedgerCheckpoint: loaded.manifest.ledgerCheckpoint,
    authorities: loaded.manifest.authorities.map(row => row.id),
    missingAuthorities: loaded.manifest.missingAuthorities ?? [],
    objectsVerified: loaded.objectManifest.objects.length,
    derivedRebuild: loaded.manifest.derived,
  };
}

export const verifyVaultDisasterRecoveryBackup = verifyRecoveryPackage;

export async function listCommittedBackups({ backupDir }) {
  const committedRoot = path.join(path.resolve(backupDir), 'committed');
  let entries;
  try { entries = await readdir(committedRoot, { withFileTypes: true }); }
  catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
  const backups = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    try {
      const loaded = await loadCommittedBackup({ backupDir, backupId: entry.name });
      verifyManifestLedger(loaded);
      backups.push({ backupId: loaded.backupId, createdAt: loaded.manifest.createdAt, manifestPath: loaded.manifestPath, recoveryPackagePath: loaded.recoveryPackagePath, manifest: loaded.manifest, recoveryPackage: loaded.recoveryPackage });
    } catch { /* orphan prepare directories and invalid commit records are never selectable */ }
  }
  return backups.sort((left, right) => left.createdAt - right.createdAt || left.backupId.localeCompare(right.backupId));
}

export async function restoreRecoveryPackage(options) {
  if (!options?.destinationDir) throw backupError('RECOVERY_DESTINATION_REQUIRED', 'An isolated recovery destination is required');
  const destination = path.resolve(options.destinationDir);
  const loaded = await loadCommittedBackup(options);
  const { decrypted, prerequisites, recoveredLedger, baseLedger } = await decryptCommittedBackup(loaded, options);
  await verifySqliteSnapshots(decrypted, loaded.manifest);
  const parent = path.dirname(destination);
  await mkdir(parent, { recursive: true });
  const staging = path.join(parent, '.restore-' + loaded.backupId + '-' + randomBytes(8).toString('hex'));
  await mkdir(staging, { mode: 0o700 });
  const restoredFiles = [];
  try {
    for (const authority of loaded.manifest.authorities) {
      const relative = safeRelativePath(loaded.recoveryPackage.restoreLayout[authority.id] ?? authority.restorePath);
      const target = path.join(staging, relative);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeDurable(target, decrypted.get('sqlite:' + authority.id));
      const inspected = inspectRawDatabase(target);
      if (!inspected.integrity.ok) throw backupError('BACKUP_INTEGRITY_FAILED', 'Restored SQLite integrity check failed: ' + authority.id);
      restoredFiles.push(relative);
    }
    const syncTarget = path.join(staging, safeRelativePath(loaded.recoveryPackage.restoreLayout.syncState));
    const syncState = JSON.parse(decrypted.get('sync-state').toString('utf8'));
    if (canonical(syncState.cursor) !== canonical(loaded.manifest.syncCursor)) throw backupError('SYNC_STATE_HASH_MISMATCH', 'Recovered sync cursor differs from BackupManifest');
    await writeDurable(syncTarget, jsonBytes(syncState));
    restoredFiles.push(loaded.recoveryPackage.restoreLayout.syncState);
    const ledgerTarget = path.join(staging, safeRelativePath(loaded.recoveryPackage.restoreLayout.revocationLedger));
    await writeDurable(ledgerTarget, jsonBytes(recoveredLedger));
    restoredFiles.push(loaded.recoveryPackage.restoreLayout.revocationLedger);
    const identityTarget = path.join(staging, safeRelativePath(loaded.recoveryPackage.restoreLayout.identity));
    await mkdir(path.dirname(identityTarget), { recursive: true, mode: 0o700 });
    await writeDurable(identityTarget, jsonBytes(prerequisites));
    restoredFiles.push(loaded.recoveryPackage.restoreLayout.identity);
    const derivedTarget = path.join(staging, safeRelativePath(loaded.recoveryPackage.restoreLayout.derivedIndexes));
    await writeDurable(derivedTarget, jsonBytes({ schemaVersion: 1, rebuildRequired: true, indexes: loaded.manifest.derived }));
    restoredFiles.push(loaded.recoveryPackage.restoreLayout.derivedIndexes);
    for (const [objectId, restorePath] of Object.entries(loaded.recoveryPackage.objectRestorePaths ?? {})) {
      const relative = safeRelativePath(restorePath);
      const plaintext = decrypted.get(objectId);
      if (!plaintext) throw backupError('BACKUP_OBJECT_MISSING', 'Recovered object is missing: ' + objectId);
      const target = path.join(staging, relative);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeDurable(target, plaintext);
      restoredFiles.push(relative);
    }
    await writeDurable(path.join(staging, 'recovery', 'BackupManifest.json'), jsonBytes(loaded.manifest));
    await writeDurable(path.join(staging, 'recovery', 'RecoveryPackage.json'), jsonBytes(loaded.recoveryPackage));
    const newRevocations = recoveredLedger.entries.slice(baseLedger.entries.length);
    if (newRevocations.length) {
      if (typeof options.replayRevocations !== 'function') throw backupError('REVOCATION_REPLAY_REQUIRED', 'Post-backup revocations require an explicit replay callback before recovery can complete');
      await options.replayRevocations({ entries: newRevocations, directory: staging, manifest: loaded.manifest, ledger: recoveredLedger });
    }
    if (await exists(destination)) {
      const info = await stat(destination);
      if (!info.isDirectory() || (await readdir(destination)).length) throw backupError('RECOVERY_DESTINATION_NOT_EMPTY', 'Recovery destination must be absent or empty');
      await rmdir(destination);
    }
    await syncDirectory(staging);
    await rename(staging, destination);
    await syncDirectory(parent);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return {
    ok: true,
    committed: true,
    backupId: loaded.backupId,
    path: destination,
    restoredFiles,
    missingAuthorities: loaded.manifest.missingAuthorities ?? [],
    ledgerCheckpoint: recoveredLedger.checkpoint,
    derivedRebuild: loaded.manifest.derived.map(row => ({ ...row, path: path.join(destination, safeRelativePath(row.restorePath ?? row.id)), rebuildRequired: true })),
    identityPrerequisites: prerequisites,
  };
}

export const restoreVaultDisasterRecoveryBackup = restoreRecoveryPackage;

export function createOperationsController(options) {
  const { dbPath, service, vectorIndex, backupDir } = options;
  let lastBackupAt = null;
  const disasterRecoveryConfigured = input => options.disasterRecovery === true || input.disasterRecovery === true || options.knowledgeDbPath !== undefined || options.legacyDbPath !== undefined || options.vectorDbPath !== undefined || options.syncState !== undefined || options.syncStatePath !== undefined || options.revocationLedger !== undefined || options.casObjects !== undefined || options.objects !== undefined || options.localWriter !== undefined || options.coordinator !== undefined;
  return {
    async health() {
      try {
        const [integrity, scopes, knowledgeIntegrity] = await Promise.all([
          checkDatabaseIntegrity(dbPath),
          service.listScopes(),
          options.knowledgeDbPath ? checkDatabaseIntegrity(options.knowledgeDbPath) : Promise.resolve(null),
        ]);
        const metrics = service.metrics?.() ?? null;
        const vectorError = typeof vectorIndex?.lastError === 'function' ? vectorIndex.lastError() : null;
        const vectorErrorCode = typeof vectorError === 'string' ? vectorError : (vectorError?.code ?? null);
        return {
          status: integrity.ok && (!knowledgeIntegrity || knowledgeIntegrity.ok) && !vectorError ? 'healthy' : 'degraded',
          storage: 'sqlite',
          integrity,
          knowledgeIntegrity,
          scopes: scopes.length,
          memories: scopes.reduce((sum, scope) => sum + Number(scope.count ?? scope.memoryCount ?? 0), 0),
          knowledgeDocuments: scopes.reduce((sum, scope) => sum + Number(scope.knowledgeCount ?? 0), 0),
          metrics,
          vectorError: vectorErrorCode,
          lastBackupAt,
        };
      } catch (error) {
        return { status: 'degraded', storage: 'sqlite', integrity: { ok: false }, knowledgeIntegrity: options.knowledgeDbPath ? { ok: false } : null, error: error?.code ?? 'STORE_UNAVAILABLE', lastBackupAt };
      }
    },
    async backup(input = {}) {
      const result = disasterRecoveryConfigured(input)
        ? await createVaultDisasterRecoveryBackup({ ...options, ...input, dbPath, vectorIndex, backupDir })
        : await backupDatabase({ dbPath, backupDir, name: input.name });
      lastBackupAt = result.createdAt ?? Date.now();
      return result;
    },
    async verifyBackup(input = {}) {
      return verifyRecoveryPackage({ backupDir, ...input });
    },
    async restoreBackup(input = {}) {
      return restoreRecoveryPackage({ backupDir, ...input });
    },
    async listBackups() {
      return listCommittedBackups({ backupDir });
    },
    checkIntegrity: () => checkDatabaseIntegrity(dbPath),
  };
}
