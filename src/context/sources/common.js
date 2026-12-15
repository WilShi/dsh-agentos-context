import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { loadSqliteDriver } from '../sqlite-driver.js';

const require = createRequire(import.meta.url);
const SECRET_KEY = /(?:authorization|cookie|credential|password|passwd|secret|token|api[-_]?key|private[-_]?key)/iu;

export class SourceError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'SourceError';
    this.code = code;
    this.retryable = options.retryable === true;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

export function fail(code, message, options) { throw new SourceError(code, message, options); }
export function nowIso(ms) { return new Date(ms).toISOString(); }
export function id(prefix) { return prefix + ':' + randomUUID(); }
export function sha256(value) { return 'sha256:' + createHash('sha256').update(value).digest('hex'); }
export function buffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  fail('INVALID_CONTENT', 'Content must be a string or byte array.');
}
export function safeJson(value) { return JSON.stringify(value ?? null); }
export function parseJson(value, fallback = null) { try { return JSON.parse(value); } catch { return fallback; } }
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
export function cleanManifest(value, depth = 0) {
  if (depth > 12) fail('INVALID_SOURCE', 'Source metadata is too deeply nested.');
  if (Array.isArray(value)) return value.slice(0, 1000).map(item => cleanManifest(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY.test(key) || typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint') continue;
    result[key] = cleanManifest(item, depth + 1);
  }
  return result;
}
export function rejectSecrets(value, depth = 0) {
  if (depth > 12 || !value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) fail('CREDENTIALS_FORBIDDEN', 'Credentials are not accepted or persisted in source manifests.');
    rejectSecrets(item, depth + 1);
  }
}
export function requiredText(value, field, max = 512) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/u.test(value)) fail('INVALID_SOURCE', field + ' is invalid.');
  return value.trim();
}
export function optionalText(value, field, max = 4096) {
  if (value === undefined || value === null || value === '') return null;
  return requiredText(value, field, max);
}
export function safeInteger(value, fallback, field, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const result = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(result) || result < min || result > max) fail('INVALID_SOURCE', field + ' is invalid.');
  return result;
}
export function validTime(value, fallback, field) {
  const result = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(result) || result < 0) fail('INVALID_TIME', field + ' must be an epoch millisecond integer.');
  return result;
}
export function scopeId(value) {
  const scope = requiredText(value, 'scope', 256);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,255}$/u.test(scope)) fail('INVALID_SCOPE', 'scope contains unsupported characters.');
  return scope;
}
export function publicUrl(value, field = 'url', allowPrivateNetwork = false) {
  let parsed;
  try { parsed = new URL(value); } catch { fail('INVALID_URL', field + ' must be an absolute HTTP(S) URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) fail('INVALID_URL', field + ' must be a credential-free HTTP(S) URL.');
  parsed.hash = '';
  if (!allowPrivateNetwork && /^(?:localhost|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|\[?(?:::1|fc|fd|fe80))/iu.test(parsed.hostname)) {
    fail('PRIVATE_NETWORK_FORBIDDEN', 'Private network sources require explicit authorization.');
  }
  return parsed;
}
export function containsPath(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
export function globRegExp(glob) {
  const pattern = requiredText(glob, 'exclude', 512);
  let output = '^';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '*') {
      if (pattern[index + 1] === '*') { output += '.*'; index++; }
      else output += '[^/]*';
    } else if (char === '?') output += '[^/]';
    else output += /[\\^$.|+()\[\]{}]/u.test(char) ? '\\' + char : char;
  }
  return new RegExp(output + '$', 'u');
}
export function excluded(relativePath, patterns) {
  const normalized = relativePath.split(path.sep).join('/');
  return patterns.some(pattern => globRegExp(pattern).test(normalized));
}
export function databaseAdapter(database) {
  if (!database) fail('DATABASE_REQUIRED', 'A SQLite database is required.');
  if (['get', 'all', 'run', 'exec', 'transaction'].every(method => typeof database[method] === 'function')) return database;
  if (typeof database.prepare !== 'function' || typeof database.exec !== 'function') fail('INVALID_DATABASE', 'A compatible SQLite adapter is required.');
  let savepoint = 0;
  return {
    raw: database,
    exec: sql => database.exec(sql),
    get: (sql, ...params) => database.prepare(sql).get(...params),
    all: (sql, ...params) => database.prepare(sql).all(...params),
    run: (sql, ...params) => database.prepare(sql).run(...params),
    transaction(fn) {
      const nested = Boolean(database.isTransaction || database.inTransaction);
      const name = 'source_sp_' + (++savepoint);
      database.exec(nested ? 'SAVEPOINT ' + name : 'BEGIN IMMEDIATE');
      try {
        const result = fn();
        database.exec(nested ? 'RELEASE SAVEPOINT ' + name : 'COMMIT');
        return result;
      } catch (error) {
        try { database.exec(nested ? 'ROLLBACK TO SAVEPOINT ' + name + '; RELEASE SAVEPOINT ' + name : 'ROLLBACK'); } catch {}
        throw error;
      }
    },
    close: () => database.close(),
  };
}
export function openSourceDatabase(dbPath) {
  requiredText(dbPath, 'dbPath', 4096);
  let raw;
  try {
    const { DatabaseSync } = loadSqliteDriver();
    raw = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false, allowExtension: false });
  } catch (error) {
    if (!['ERR_UNKNOWN_BUILTIN_MODULE', 'MODULE_NOT_FOUND'].includes(error?.code)) throw error;
    const Database = require('better-sqlite3');
    raw = new Database(dbPath);
  }
  raw.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF;');
  if (dbPath !== ':memory:') raw.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
  return databaseAdapter(raw);
}
export function immutable(db, table, keys) {
  for (const action of ['UPDATE', 'DELETE']) db.exec('CREATE TRIGGER IF NOT EXISTS ' + table + '_' + action.toLowerCase() + '_immutable BEFORE ' + action + ' ON ' + table + " BEGIN SELECT RAISE(ABORT, 'immutable source evidence'); END");
  const duplicate = keys.map(key => key + '=NEW.' + key).join(' AND ');
  db.exec('CREATE TRIGGER IF NOT EXISTS ' + table + '_insert_immutable BEFORE INSERT ON ' + table + ' WHEN EXISTS(SELECT 1 FROM ' + table + ' WHERE ' + duplicate + ") BEGIN SELECT RAISE(ABORT, 'immutable source evidence'); END");
}
export function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() { signal?.removeEventListener('abort', aborted); resolve(); }
    function aborted() { clearTimeout(timer); reject(new SourceError('CANCELLED', 'The source operation was cancelled.')); }
    signal?.addEventListener('abort', aborted, { once: true });
  });
}
