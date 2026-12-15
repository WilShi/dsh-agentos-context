import { databaseAdapter, nowIso, openSourceDatabase, safeJson } from './common.js';

export class SourceStateStore {
  constructor(options = {}) {
    this.db = options.database ? databaseAdapter(options.database) : options.dbPath ? openSourceDatabase(options.dbPath) : null;
    this.ownsDatabase = Boolean(!options.database && this.db);
    this.memory = new Map();
    this.runs = [];
    this.db?.exec(`CREATE TABLE IF NOT EXISTS source_fetch_states (
      source_id TEXT NOT NULL, uri TEXT NOT NULL, etag TEXT, last_modified TEXT, content_hash TEXT,
      size INTEGER NOT NULL DEFAULT 0, last_attempt_at INTEGER, last_success_at INTEGER, last_error_at INTEGER,
      consecutive_failures INTEGER NOT NULL DEFAULT 0, metadata_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY(source_id,uri)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS source_fetch_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, started_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL, outcome TEXT NOT NULL, item_count INTEGER NOT NULL,
      error_code TEXT, details_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS source_fetch_runs_source ON source_fetch_runs(source_id,id);`);
  }
  key(sourceId, uri) { return sourceId + '\0' + uri; }
  get(sourceId, uri) {
    const row = this.db?.get('SELECT * FROM source_fetch_states WHERE source_id=? AND uri=?', sourceId, uri) ?? this.memory.get(this.key(sourceId, uri));
    if (!row) return null;
    return {
      sourceId, uri, etag: row.etag ?? null, lastModified: row.lastModified ?? row.last_modified ?? null,
      contentHash: row.contentHash ?? row.content_hash ?? null, size: Number(row.size ?? 0),
      lastAttemptAt: row.lastAttemptAt ?? (row.last_attempt_at === null || row.last_attempt_at === undefined ? null : nowIso(Number(row.last_attempt_at))),
      lastSuccessAt: row.lastSuccessAt ?? (row.last_success_at === null || row.last_success_at === undefined ? null : nowIso(Number(row.last_success_at))),
      lastErrorAt: row.lastErrorAt ?? (row.last_error_at === null || row.last_error_at === undefined ? null : nowIso(Number(row.last_error_at))),
      consecutiveFailures: Number(row.consecutiveFailures ?? row.consecutive_failures ?? 0),
      metadata: row.metadata ?? JSON.parse(row.metadata_json ?? '{}'),
    };
  }
  list(sourceId) {
    const uris = this.db ? this.db.all('SELECT uri FROM source_fetch_states WHERE source_id=? ORDER BY uri', sourceId).map(row => row.uri) : [...this.memory.values()].filter(row => row.sourceId === sourceId).map(row => row.uri).sort();
    return uris.map(uri => this.get(sourceId, uri));
  }
  save(sourceId, uri, state) {
    const previous = this.get(sourceId, uri) ?? {};
    const merged = { ...previous, ...state };
    const record = {
      sourceId, uri, etag: merged.etag ?? null, lastModified: merged.lastModified ?? null,
      contentHash: merged.contentHash ?? null, size: Number(merged.size ?? 0),
      lastAttemptAt: merged.lastAttemptAt ?? null, lastSuccessAt: merged.lastSuccessAt ?? null,
      lastErrorAt: merged.lastErrorAt ?? null, consecutiveFailures: Number(merged.consecutiveFailures ?? 0),
      metadata: merged.metadata ?? {},
    };
    if (this.db) this.db.run(`INSERT INTO source_fetch_states
      (source_id,uri,etag,last_modified,content_hash,size,last_attempt_at,last_success_at,last_error_at,consecutive_failures,metadata_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id,uri) DO UPDATE SET
      etag=excluded.etag,last_modified=excluded.last_modified,content_hash=excluded.content_hash,size=excluded.size,
      last_attempt_at=excluded.last_attempt_at,last_success_at=excluded.last_success_at,last_error_at=excluded.last_error_at,
      consecutive_failures=excluded.consecutive_failures,metadata_json=excluded.metadata_json`,
      sourceId, uri, record.etag, record.lastModified, record.contentHash, record.size,
      typeof record.lastAttemptAt === 'number' ? record.lastAttemptAt : null,
      typeof record.lastSuccessAt === 'number' ? record.lastSuccessAt : null,
      typeof record.lastErrorAt === 'number' ? record.lastErrorAt : null,
      record.consecutiveFailures, safeJson(record.metadata));
    else this.memory.set(this.key(sourceId, uri), record);
    return this.get(sourceId, uri);
  }
  success(sourceId, uri, state, at) {
    return this.save(sourceId, uri, { ...state, lastAttemptAt: at, lastSuccessAt: at, consecutiveFailures: 0 });
  }
  failure(sourceId, uri, at, metadata = {}) {
    const previous = this.get(sourceId, uri);
    return this.save(sourceId, uri, { lastAttemptAt: at, lastErrorAt: at, consecutiveFailures: (previous?.consecutiveFailures ?? 0) + 1, metadata });
  }
  recordRun(run) {
    if (this.db) this.db.run('INSERT INTO source_fetch_runs (source_id,started_at,finished_at,outcome,item_count,error_code,details_json) VALUES (?,?,?,?,?,?,?)', run.sourceId, run.startedAt, run.finishedAt, run.outcome, run.itemCount ?? 0, run.errorCode ?? null, safeJson(run.details ?? {}));
    else this.runs.push({ ...run });
  }
  history(sourceId, limit = 50) {
    const capped = Math.max(1, Math.min(1000, Number(limit) || 50));
    if (this.db) return this.db.all('SELECT * FROM source_fetch_runs WHERE source_id=? ORDER BY id DESC LIMIT ?', sourceId, capped).map(row => ({ id: Number(row.id), sourceId: row.source_id, startedAt: nowIso(Number(row.started_at)), finishedAt: nowIso(Number(row.finished_at)), outcome: row.outcome, itemCount: Number(row.item_count), errorCode: row.error_code, details: JSON.parse(row.details_json) }));
    return this.runs.filter(run => run.sourceId === sourceId).slice(-capped).reverse();
  }
  remove(sourceId, uri) {
    if (this.db) this.db.run('DELETE FROM source_fetch_states WHERE source_id=? AND uri=?', sourceId, uri);
    else this.memory.delete(this.key(sourceId, uri));
  }
  close() { if (this.ownsDatabase) this.db.close(); }
}
