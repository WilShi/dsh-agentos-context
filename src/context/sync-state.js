/**
 * Durable P1-119 sync state. All methods are synchronous so they can join the
 * owning LocalWriter's BEGIN IMMEDIATE transaction and fencing-epoch check.
 */
const DDL = `
CREATE TABLE IF NOT EXISTS ctx_sync_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  idempotency_hash TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  device_key TEXT NOT NULL,
  device_counter INTEGER NOT NULL,
  origin_revision_key TEXT NOT NULL UNIQUE,
  base_revision_key TEXT NOT NULL,
  nonce TEXT UNIQUE,
  status TEXT NOT NULL CHECK(status IN ('applied','conflict')),
  record_json TEXT NOT NULL,
  event_json TEXT NOT NULL,
  conflict_json TEXT,
  UNIQUE(device_key,device_counter)
) STRICT;
CREATE INDEX IF NOT EXISTS ctx_sync_events_base ON ctx_sync_events(base_revision_key,seq);
CREATE INDEX IF NOT EXISTS ctx_sync_events_device ON ctx_sync_events(device_key,seq);
CREATE TABLE IF NOT EXISTS ctx_sync_conflicts (
  base_revision_key TEXT PRIMARY KEY,
  winner_event_id TEXT NOT NULL,
  conflict_json TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_sync_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  event_id TEXT,
  entry_json TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ctx_sync_audit_event ON ctx_sync_audit(event_id,seq);
CREATE TABLE IF NOT EXISTS ctx_sync_reconciliations (
  reconciliation_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  idempotency_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  entry_json TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ctx_sync_reconciliation_event ON ctx_sync_reconciliations(event_id,status);
CREATE TABLE IF NOT EXISTS ctx_sync_inbox (
  event_id TEXT PRIMARY KEY,
  idempotency_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('received','deferred','applied','conflict','reconcile_required')),
  event_json TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ctx_sync_inbox_status ON ctx_sync_inbox(status,event_id);
CREATE TABLE IF NOT EXISTS ctx_sync_meta (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_sync_replays (
  event_id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL UNIQUE,
  idempotency_hash TEXT NOT NULL,
  record_json TEXT NOT NULL
) STRICT;
`;

function encode(value) {
  const result = JSON.stringify(value === undefined ? null : value);
  if (result === undefined) throw new SyncStateError('INVALID_SYNC_STATE', 'The sync state must be JSON serializable.');
  return result;
}
function decode(value) { return JSON.parse(value); }
function copy(value) { return value === undefined ? undefined : decode(encode(value)); }

export class SyncStateError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'SyncStateError';
    this.code = code;
  }
}
function fail(code, message) { throw new SyncStateError(code, message); }
function isDatabase(value) {
  return value && ['transaction', 'get', 'all', 'run', 'exec'].every(method => typeof value[method] === 'function');
}

export class PersistentSyncState {
  constructor(options = {}) {
    const database = isDatabase(options) ? options : options.database ?? options.db;
    if (!isDatabase(database)) fail('INVALID_INPUT', 'A transactional SQLite adapter is required.');
    this.database = database;
    this.persistent = true;
    this.kind = 'sqlite-sync-state-v1';
    this.database.transaction(() => { this.database.exec(DDL); });
  }

  getEvent(eventId) {
    const row = this.database.get('SELECT record_json FROM ctx_sync_events WHERE event_id=?', eventId);
    return row ? decode(row.record_json) : undefined;
  }

  getCounter(key, counter) {
    const row = counter === undefined
      ? this.database.get('SELECT record_json FROM ctx_sync_events WHERE device_key=? ORDER BY seq DESC LIMIT 1', key)
      : this.database.get('SELECT record_json FROM ctx_sync_events WHERE device_key=? AND device_counter=?', key, counter);
    return row ? decode(row.record_json) : undefined;
  }

  getOriginRevision(key) {
    const row = this.database.get('SELECT record_json FROM ctx_sync_events WHERE origin_revision_key=?', key);
    return row ? decode(row.record_json) : undefined;
  }

  listRevisionConflicts(key) {
    return this.database.all('SELECT record_json FROM ctx_sync_events WHERE base_revision_key=? ORDER BY seq', key).map(row => decode(row.record_json));
  }

  listConflicts() {
    return this.database.all('SELECT conflict_json FROM ctx_sync_conflicts ORDER BY base_revision_key').map(row => decode(row.conflict_json));
  }

  getNonce(nonce) {
    const row = this.database.get('SELECT record_json FROM ctx_sync_events WHERE nonce=?', nonce);
    if (row) return decode(row.record_json);
    const replay = this.database.get('SELECT record_json FROM ctx_sync_replays WHERE nonce=?', nonce);
    return replay ? decode(replay.record_json) : undefined;
  }

  getReplay(eventId) {
    const row = this.database.get('SELECT record_json FROM ctx_sync_replays WHERE event_id=?', eventId);
    return row ? decode(row.record_json) : undefined;
  }

  /** Reserve both replay dimensions inside the caller's LocalWriter transaction. */
  recordReplay(record) {
    if (record?.nonce === undefined || record?.nonce === null) return undefined;
    if (!record.eventId || !record.idempotencyHash || typeof record.nonce !== 'string' || !record.nonce) fail('INVALID_SYNC_STATE', 'A replay identity requires eventId, idempotencyHash and nonce.');
    const previous = this.getReplay(record.eventId);
    if (previous) {
      if (previous.idempotencyHash !== record.idempotencyHash) fail('IDEMPOTENCY_CONFLICT', 'The replay event identity has a different payload.');
      if (previous.nonce !== record.nonce) fail('REPLAY_NONCE_MISMATCH', 'The replay event identity has a different nonce.');
      return previous;
    }
    const nonceOwner = this.getNonce(record.nonce);
    if (nonceOwner && nonceOwner.eventId !== record.eventId) fail('NONCE_REUSE', 'The nonce is already owned.');
    const value = { eventId: record.eventId, nonce: record.nonce, idempotencyHash: record.idempotencyHash };
    this.database.run('INSERT INTO ctx_sync_replays(event_id,nonce,idempotency_hash,record_json) VALUES (?,?,?,?)', value.eventId, value.nonce, value.idempotencyHash, encode(value));
    return copy(value);
  }

  stageEvent(eventOrRecord, status = 'received') {
    const event = eventOrRecord?.event ?? eventOrRecord;
    if (!event?.eventId || !event.idempotencyHash) fail('INVALID_SYNC_STATE', 'A canonical event is required.');
    const previous = this.database.get('SELECT * FROM ctx_sync_inbox WHERE event_id=?', event.eventId);
    if (previous) {
      if (previous.idempotency_hash !== event.idempotencyHash) fail('IDEMPOTENCY_CONFLICT', 'The inbox event identity has a different payload.');
      if (previous.status !== status) this.database.run('UPDATE ctx_sync_inbox SET status=? WHERE event_id=?', status, event.eventId);
      return { eventId: event.eventId, status, event: decode(previous.event_json) };
    }
    this.database.run('INSERT INTO ctx_sync_inbox(event_id,idempotency_hash,status,event_json) VALUES (?,?,?,?)', event.eventId, event.idempotencyHash, status, encode(event));
    return { eventId: event.eventId, status, event: copy(event) };
  }

  recordEvent(record) {
    const previous = this.getEvent(record.eventId);
    if (previous) {
      if (previous.idempotencyHash !== record.idempotencyHash) fail('IDEMPOTENCY_CONFLICT', 'The event identity has a different payload.');
      this.recordReplay(record);
      return previous;
    }
    const counter = this.getCounter(record.deviceKey, record.deviceCounter);
    if (counter && counter.eventId !== record.eventId) fail('IDEMPOTENCY_CONFLICT', 'The device counter is already owned.');
    const origin = this.getOriginRevision(record.originRevisionKey);
    if (origin && origin.eventId !== record.eventId) fail('ORIGIN_REVISION_CONFLICT', 'The origin revision is already owned.');
    if (record.nonce !== undefined) {
      const nonce = this.getNonce(record.nonce);
      if (nonce && nonce.eventId !== record.eventId) fail('NONCE_REUSE', 'The nonce is already owned.');
    }
    this.recordReplay(record);
    this.database.run(`INSERT INTO ctx_sync_events(
      event_id,idempotency_hash,payload_hash,device_key,device_counter,origin_revision_key,
      base_revision_key,nonce,status,record_json,event_json,conflict_json
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      record.eventId, record.idempotencyHash, record.payloadHash, record.deviceKey, record.deviceCounter,
      record.originRevisionKey, record.baseRevisionKey, record.nonce ?? null, record.status,
      encode(record), encode(record.event), record.conflict == null ? null : encode(record.conflict));
    if (record.conflict) {
      this.database.run(`INSERT INTO ctx_sync_conflicts(base_revision_key,winner_event_id,conflict_json) VALUES (?,?,?)
        ON CONFLICT(base_revision_key) DO UPDATE SET winner_event_id=excluded.winner_event_id,conflict_json=excluded.conflict_json`,
        record.baseRevisionKey, record.conflict.winnerEventId, encode(record.conflict));
    }
    this.stageEvent(record.event, record.status);
    return copy(record);
  }

  appendAudit(entry) {
    this.database.run('INSERT INTO ctx_sync_audit(action,event_id,entry_json) VALUES (?,?,?)', entry.action, entry.eventId ?? null, encode(entry));
    return copy(entry);
  }

  listAudit() {
    return this.database.all('SELECT entry_json FROM ctx_sync_audit ORDER BY seq').map(row => decode(row.entry_json));
  }

  addReconciliation(entry) {
    const previous = this.getReconciliation(entry.reconciliationId);
    if (previous) {
      if (previous.idempotencyHash !== entry.idempotencyHash) fail('IDEMPOTENCY_CONFLICT', 'The reconciliation identity has a different payload.');
      return previous;
    }
    this.database.run(`INSERT INTO ctx_sync_reconciliations(
      reconciliation_id,event_id,idempotency_hash,status,entry_json
    ) VALUES (?,?,?,?,?)`, entry.reconciliationId, entry.eventId, entry.idempotencyHash, entry.status, encode(entry));
    if (entry.event) this.stageEvent(entry.event, 'reconcile_required');
    return copy(entry);
  }

  getReconciliation(reconciliationId) {
    const row = this.database.get('SELECT entry_json FROM ctx_sync_reconciliations WHERE reconciliation_id=?', reconciliationId);
    return row ? decode(row.entry_json) : undefined;
  }

  getReconciliationForEvent(eventId) {
    const row = this.database.get("SELECT entry_json FROM ctx_sync_reconciliations WHERE event_id=? AND status='pending' ORDER BY reconciliation_id LIMIT 1", eventId);
    return row ? decode(row.entry_json) : undefined;
  }

  listReconciliations(options = {}) {
    const rows = options.status
      ? this.database.all('SELECT entry_json FROM ctx_sync_reconciliations WHERE status=? ORDER BY reconciliation_id', options.status)
      : this.database.all('SELECT entry_json FROM ctx_sync_reconciliations ORDER BY reconciliation_id');
    return rows.map(row => decode(row.entry_json));
  }

  getInboxEvent(eventId) {
    const row = this.database.get('SELECT event_json FROM ctx_sync_inbox WHERE event_id=?', eventId);
    return row ? decode(row.event_json) : undefined;
  }

  listInbox() {
    return this.database.all('SELECT * FROM ctx_sync_inbox ORDER BY event_id').map(row => ({
      eventId: row.event_id,
      idempotencyHash: row.idempotency_hash,
      status: row.status,
      event: decode(row.event_json),
    }));
  }

  listPendingEvents() {
    return this.database.all("SELECT event_json FROM ctx_sync_inbox WHERE status IN ('received','deferred') ORDER BY event_id").map(row => decode(row.event_json));
  }

  getInboxCursor() {
    const row = this.database.get("SELECT value_json FROM ctx_sync_meta WHERE key='inboxCursor'");
    return row ? decode(row.value_json) : null;
  }
  setInboxCursor(cursor) {
    this.database.run(`INSERT INTO ctx_sync_meta(key,value_json) VALUES ('inboxCursor',?)
      ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`, encode(cursor));
    return copy(cursor);
  }
  getCursor() { return this.getInboxCursor(); }
  setCursor(cursor) { return this.setInboxCursor(cursor); }

  snapshot() {
    return {
      events: this.database.all('SELECT record_json FROM ctx_sync_events ORDER BY seq').map(row => decode(row.record_json)),
      auditLog: this.listAudit(),
      reconciliations: this.listReconciliations(),
      inboxCursor: this.getInboxCursor(),
      conflicts: this.database.all('SELECT record_json FROM ctx_sync_events ORDER BY seq').map(row => decode(row.record_json)),
      conflictDecisions: this.listConflicts(),
      inbox: this.listInbox(),
      replays: this.database.all('SELECT record_json FROM ctx_sync_replays ORDER BY event_id').map(row => decode(row.record_json)),
    };
  }
}

export function createPersistentSyncState(options) { return new PersistentSyncState(options); }
export const createSqliteSyncState = createPersistentSyncState;
export const createSQLiteSyncState = createPersistentSyncState;
export const SqliteSyncState = PersistentSyncState;
export const SQLiteSyncState = PersistentSyncState;
