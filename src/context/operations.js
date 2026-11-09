import { copyFile, mkdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { openSqlite } from './sqlite.js';

function backupName(value) {
  const name = value ?? 'agentos-' + Date.now() + '.db';
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,120}\.db$/u.test(name) || name === '.' || name === '..') throw Object.assign(new Error('Invalid backup filename'), { code: 'INVALID_BACKUP_NAME' });
  return name;
}

export async function checkDatabaseIntegrity(dbPath) {
  if (dbPath === ':memory:') return { ok: true, integrity: 'memory', foreignKeyViolations: 0 };
  const db = openSqlite(dbPath);
  try {
    const integrity = db.get('PRAGMA integrity_check');
    const foreignKeys = db.all('PRAGMA foreign_key_check');
    return { ok: integrity?.integrity_check === 'ok' && foreignKeys.length === 0, integrity: integrity?.integrity_check ?? 'unknown', foreignKeyViolations: foreignKeys.length };
  } finally {
    db.close();
  }
}

export async function backupDatabase({ dbPath, backupDir, name }) {
  if (dbPath === ':memory:') return { disabled: true, reason: 'in-memory database has no file backup' };
  const filename = backupName(name);
  const directory = path.resolve(backupDir);
  const destination = path.resolve(directory, filename);
  if (destination !== path.join(directory, filename) || !destination.startsWith(directory + path.sep)) throw Object.assign(new Error('Backup path is outside backup directory'), { code: 'BACKUP_PATH_OUTSIDE_ROOT' });
  await stat(dbPath);
  await mkdir(directory, { recursive: true });
  const db = openSqlite(dbPath);
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); }
  await copyFile(dbPath, destination, constants.COPYFILE_EXCL);
  const integrity = await checkDatabaseIntegrity(destination);
  if (!integrity.ok) throw Object.assign(new Error('Backup integrity check failed'), { code: 'BACKUP_INTEGRITY_FAILED' });
  const info = await stat(destination);
  return { path: destination, bytes: info.size, createdAt: Date.now(), integrity };
}

export function createOperationsController({ dbPath, service, vectorIndex, backupDir }) {
  let lastBackupAt = null;
  return {
    async health() {
      try {
        const [integrity, scopes] = await Promise.all([checkDatabaseIntegrity(dbPath), service.listScopes()]);
        const metrics = service.metrics?.() ?? null;
        const vectorError = typeof vectorIndex?.lastError === 'function' ? vectorIndex.lastError() : null;
        return {
          status: integrity.ok && !vectorError ? 'healthy' : 'degraded',
          storage: 'sqlite',
          integrity,
          scopes: scopes.length,
          memories: scopes.reduce((sum, scope) => sum + Number(scope.count ?? scope.memoryCount ?? 0), 0),
          knowledgeDocuments: scopes.reduce((sum, scope) => sum + Number(scope.knowledgeCount ?? 0), 0),
          metrics,
          vectorError: vectorError?.code ?? null,
          lastBackupAt,
        };
      } catch (error) {
        return { status: 'degraded', storage: 'sqlite', integrity: { ok: false }, error: error?.code ?? 'STORE_UNAVAILABLE', lastBackupAt };
      }
    },
    async backup(input = {}) {
      const result = await backupDatabase({ dbPath, backupDir, name: input.name });
      lastBackupAt = result.createdAt ?? Date.now();
      return result;
    },
    checkIntegrity: () => checkDatabaseIntegrity(dbPath),
  };
}
