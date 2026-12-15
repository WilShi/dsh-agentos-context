import { createLocalWriter } from '../local-writer.js';
import { SourceError, cleanManifest, databaseAdapter, fail, id, nowIso, openSourceDatabase, parseJson, requiredText, safeInteger, safeJson, scopeId, sha256, validTime } from './common.js';

const DDL = `
CREATE TABLE IF NOT EXISTS source_jobs (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, scope_id TEXT NOT NULL, status TEXT NOT NULL,
  run_at INTEGER NOT NULL, interval_ms INTEGER, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL,
  lease_epoch INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_incarnation TEXT, lease_until INTEGER,
  cancel_requested INTEGER NOT NULL DEFAULT 0, command_id TEXT NOT NULL UNIQUE, last_error TEXT,
  recovery_count INTEGER NOT NULL DEFAULT 0, result_json TEXT, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, finished_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS source_jobs_due ON source_jobs(status,run_at,lease_until);
CREATE INDEX IF NOT EXISTS source_jobs_source ON source_jobs(source_id,created_at);
CREATE TABLE IF NOT EXISTS source_checkpoints (
  source_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, last_job_id TEXT, last_success_at INTEGER,
  next_run_at INTEGER, result_json TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS source_frequencies (
  source_id TEXT PRIMARY KEY, interval_ms INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL
) STRICT;
`;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const NO_RETRY = new Set(['CANCELLED', 'SOURCE_REVOKED', 'SOURCE_DELETED', 'SOURCE_DISABLED', 'SOURCE_NOT_FOUND', 'SCOPE_FORBIDDEN', 'PATH_FORBIDDEN', 'PATH_EXCLUDED', 'PATH_TRAVERSAL', 'URL_FORBIDDEN', 'PRIVATE_NETWORK_FORBIDDEN', 'ROBOTS_FORBIDDEN', 'CREDENTIALS_FORBIDDEN', 'RESOURCE_LIMIT', 'INVALID_SOURCE', 'INVALID_FEED', 'INVALID_GITHUB_RESPONSE', 'MALICIOUS_XML', 'HASH_COLLISION']);
function publicJob(row) {
  if (!row) return null;
  const time = value => value === null || value === undefined ? null : nowIso(Number(value));
  return {
    id: row.id, sourceId: row.source_id, scopeId: row.scope_id, status: row.status,
    runAt: time(row.run_at), runAtMs: Number(row.run_at), intervalMs: row.interval_ms === null ? null : Number(row.interval_ms),
    attempts: Number(row.attempts), maxAttempts: Number(row.max_attempts), leaseEpoch: Number(row.lease_epoch),
    leaseOwner: row.lease_owner, leaseIncarnation: row.lease_incarnation, leaseUntil: time(row.lease_until), leaseUntilMs: row.lease_until === null ? null : Number(row.lease_until),
    cancelRequested: row.cancel_requested === 1, commandId: row.command_id, lastError: row.last_error,
    recoveryCount: Number(row.recovery_count), result: parseJson(row.result_json, null), createdAt: time(row.created_at), updatedAt: time(row.updated_at), finishedAt: time(row.finished_at),
  };
}

export class PersistentScheduler {
  constructor(options = {}) {
    if (!options.registry || !options.evidenceStore || !options.fetcher) fail('INVALID_SCHEDULER', 'registry, evidenceStore, and fetcher are required.');
    this.registry = options.registry;
    this.evidenceStore = options.evidenceStore;
    this.fetcher = options.fetcher;
    this.stateStore = options.stateStore ?? options.fetcher.stateStore ?? null;
    this.db = options.database ? databaseAdapter(options.database) : openSourceDatabase(options.dbPath ?? ':memory:');
    this.ownsDatabase = !options.database;
    this.now = options.now ?? Date.now;
    this.schedulerId = requiredText(options.schedulerId ?? id('scheduler'), 'schedulerId', 256);
    this.incarnationId = requiredText(options.incarnationId ?? id('incarnation'), 'incarnationId', 256);
    this.leaseMs = safeInteger(options.leaseMs, 15_000, 'leaseMs', 10, 3_600_000);
    this.tickMs = safeInteger(options.tickMs, 1000, 'tickMs', 10, 3_600_000);
    this.retryBaseMs = safeInteger(options.retryBaseMs, 1000, 'retryBaseMs', 0, 3_600_000);
    this.maxRetryBackoffMs = safeInteger(options.maxRetryBackoffMs, 300_000, 'maxRetryBackoffMs', 0, 86_400_000);
    this.db.exec(DDL);
    this.started = false;
    this.closed = false;
    this.timer = null;
    this.controllers = new Map();
    this.claims = new Map();
    this.lastResults = new Map();
    this.inFlight = new Set();
    const registration = {
      prepare: args => this._prepareJob(args),
      commit: args => this._commitJob(args),
    };
    this.writer = options.writer ?? createLocalWriter({
      database: this.db, role: 'source', writerId: this.schedulerId, incarnationId: this.incarnationId,
      leaseMs: Math.max(this.leaseMs, 30_000), now: this.now, coordinator: options.coordinator,
      commands: { 'source.poll': registration },
    });
    this.ownsWriter = !options.writer;
  }
  time() { return validTime(this.now(), undefined, 'scheduler clock'); }
  writerRegistration() {
    return { prepare: args => this._prepareJob(args), commit: args => this._commitJob(args) };
  }
  getJob(jobId) { return publicJob(this.db.get('SELECT * FROM source_jobs WHERE id=?', jobId)); }
  listJobs(filter = {}) {
    const clauses = [];
    const params = [];
    if (filter.sourceId) { clauses.push('source_id=?'); params.push(filter.sourceId); }
    if (filter.scope ?? filter.scopeId) { clauses.push('scope_id=?'); params.push(scopeId(filter.scope ?? filter.scopeId)); }
    if (filter.status) { clauses.push('status=?'); params.push(filter.status); }
    const limit = safeInteger(filter.limit, 100, 'limit', 1, 1000);
    return this.db.all('SELECT * FROM source_jobs' + (clauses.length ? ' WHERE ' + clauses.join(' AND ') : '') + ' ORDER BY created_at DESC,id DESC LIMIT ' + limit, ...params).map(publicJob);
  }
  schedule(sourceId, options = {}) {
    const source = this.registry.assertActive(sourceId, options.scope);
    const at = this.time();
    const runAt = validTime(options.runAt, at, 'runAt');
    const frequency = this.db.get('SELECT * FROM source_frequencies WHERE source_id=?', sourceId);
    const intervalMs = options.intervalMs === null || (options.intervalMs === undefined && !frequency && source.pollIntervalMs === null)
      ? null
      : safeInteger(options.intervalMs, frequency ? Number(frequency.interval_ms) : source.pollIntervalMs, 'intervalMs', 100, 31_536_000_000);
    if (frequency && frequency.enabled !== 1 && options.force !== true) fail('SOURCE_DISABLED', 'Scheduling is disabled for this source.');
    if (options.dedupe !== false) {
      const existing = this.db.get("SELECT id FROM source_jobs WHERE source_id=? AND status IN ('queued','running') ORDER BY created_at LIMIT 1", sourceId);
      if (existing) return { ...this.getJob(existing.id), duplicate: true };
    }
    const jobId = options.jobId ? requiredText(options.jobId, 'jobId', 256) : id('job');
    const maxAttempts = safeInteger(options.maxAttempts, 3, 'maxAttempts', 1, 100);
    const commandId = 'source.poll:' + jobId;
    try {
      this.db.run(`INSERT INTO source_jobs
        (id,source_id,scope_id,status,run_at,interval_ms,attempts,max_attempts,command_id,created_at,updated_at)
        VALUES (?,?,?,'queued',?,?,0,?,?,?,?)`, jobId, sourceId, source.scope, runAt, intervalMs ?? null, maxAttempts, commandId, at, at);
    } catch (error) {
      if (String(error?.message).includes('UNIQUE')) return { ...this.getJob(jobId), duplicate: true };
      throw error;
    }
    return { ...this.getJob(jobId), duplicate: false };
  }
  setFrequency(sourceId, intervalMs, enabled = true) {
    const source = this.registry.require(sourceId);
    const interval = safeInteger(intervalMs, undefined, 'intervalMs', 100, 31_536_000_000);
    const at = this.time();
    this.db.run('INSERT INTO source_frequencies (source_id,interval_ms,enabled,updated_at) VALUES (?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET interval_ms=excluded.interval_ms,enabled=excluded.enabled,updated_at=excluded.updated_at', sourceId, interval, enabled ? 1 : 0, at);
    if (!enabled) this.db.run("UPDATE source_jobs SET status='cancelled',cancel_requested=1,finished_at=?,updated_at=?,last_error='SCHEDULE_DISABLED' WHERE source_id=? AND status='queued'", at, at, sourceId);
    this.db.run('INSERT INTO source_checkpoints (source_id,scope_id,next_run_at) VALUES (?,?,?) ON CONFLICT(source_id) DO UPDATE SET next_run_at=excluded.next_run_at', sourceId, source.scope, enabled ? at + interval : null);
    if (enabled) this.schedule(sourceId, { runAt: at + interval, intervalMs: interval, dedupe: false, force: true });
    return { sourceId, intervalMs: interval, enabled: Boolean(enabled) };
  }
  cancelSource(sourceId, reason = 'SOURCE_REVOKED') {
    const at = this.time();
    const result = this.db.run("UPDATE source_jobs SET status='cancelled',cancel_requested=1,last_error=?,finished_at=?,updated_at=? WHERE source_id=? AND status='queued'", reason, at, at, sourceId);
    let aborted = 0;
    for (const [jobId, controller] of this.controllers) {
      if (this.getJob(jobId)?.sourceId !== sourceId) continue;
      controller.abort(new SourceError(reason, 'The source authorization changed during collection.'));
      aborted++;
    }
    return { cancelled: Number(result.changes), aborted };
  }
  recover() {
    const at = this.time();
    const cancelled = this.db.run(`UPDATE source_jobs SET status='cancelled',lease_owner=NULL,lease_incarnation=NULL,
      lease_until=NULL,last_error='CANCELLED',updated_at=?,finished_at=?
      WHERE status='running' AND cancel_requested=1 AND lease_until IS NOT NULL AND lease_until<=?`, at, at, at);
    const result = this.db.run(`UPDATE source_jobs SET status='queued',lease_owner=NULL,lease_incarnation=NULL,
      lease_until=NULL,recovery_count=recovery_count+1,last_error='RECOVERED_EXPIRED_LEASE',updated_at=?,finished_at=NULL
      WHERE status='running' AND cancel_requested=0 AND lease_until IS NOT NULL AND lease_until<=?`, at, at);
    return { recovered: Number(result.changes), cancelled: Number(cancelled.changes), at: nowIso(at) };
  }
  async runDue(options = {}) {
    this.recover();
    const at = this.time();
    const limit = safeInteger(options.limit, 20, 'limit', 1, 100);
    const rows = this.db.all("SELECT id FROM source_jobs WHERE status='queued' AND cancel_requested=0 AND run_at<=? ORDER BY run_at,created_at,id LIMIT " + limit, at);
    const results = [];
    for (const row of rows) {
      try { results.push(await this.runJob(row.id)); }
      catch (error) { results.push({ jobId: row.id, status: 'error', errorCode: error.code ?? 'COMMAND_FAILED', job: this.getJob(row.id) }); }
    }
    return results;
  }
  async ingest(sourceId, options = {}) {
    const job = this.schedule(sourceId, { runAt: 0, intervalMs: null, scope: options.scope, dedupe: false });
    const result = await this.runJob(job.id);
    return { fetch: this.lastResults.get(job.id), evidence: result.result, job: result };
  }
  runJob(jobId) {
    const job = this.getJob(requiredText(jobId, 'jobId', 256));
    if (!job) fail('JOB_NOT_FOUND', 'The scheduled job does not exist.');
    if (job.status === 'succeeded') return Promise.resolve({ jobId, status: 'succeeded', result: job.result, duplicate: true });
    if (job.status === 'cancelled') return Promise.resolve({ jobId, status: 'cancelled', duplicate: true });
    if (job.status === 'running' && job.leaseUntilMs !== null && job.leaseUntilMs > this.time()) fail('JOB_LEASED', 'The job is owned by a live scheduler incarnation.');
    let promise;
    promise = this.writer.executeAsync({
      commandId: job.commandId, type: 'source.poll', scopeId: job.scopeId,
      payload: { jobId }, outbox: true,
      effect: { write: true, derived: true, roles: ['source'], manifest: { schema_version: 'effect/v1', tool: 'source.poll', type: 'source.poll', target: 'evidence', operation: 'collect', lease_required: true, writes: ['source_jobs', 'source_checkpoints', 'evidence_*'] } },
    }).then(result => { this.claims.delete(jobId); return { jobId, status: result?.status === 'cancelled' ? 'cancelled' : 'succeeded', result }; }, error => {
      const claim = this.claims.get(jobId);
      if (claim) { try { this._handleFailure(claim, error); } finally { this.claims.delete(jobId); } }
      throw error;
    }).finally(() => this.inFlight.delete(promise));
    this.inFlight.add(promise);
    return promise;
  }
  _claimJob(jobId) {
    return this.db.transaction(() => {
      const row = this.db.get('SELECT * FROM source_jobs WHERE id=?', jobId);
      if (!row) fail('JOB_NOT_FOUND', 'The scheduled job does not exist.');
      if (row.status === 'succeeded' || row.status === 'cancelled') return { skip: true, status: row.status, result: parseJson(row.result_json, null) };
      if (row.cancel_requested === 1) {
        this.db.run("UPDATE source_jobs SET status='cancelled',finished_at=?,updated_at=?,last_error='CANCELLED' WHERE id=?", this.time(), this.time(), jobId);
        return { skip: true, status: 'cancelled' };
      }
      if (row.status === 'running') {
        if (row.lease_until !== null && Number(row.lease_until) > this.time()) fail('JOB_LEASED', 'The job lease is still active.');
        this.db.run('UPDATE source_jobs SET recovery_count=recovery_count+1 WHERE id=?', jobId);
      }
      if (Number(row.attempts) >= Number(row.max_attempts)) {
        this.db.run("UPDATE source_jobs SET status='failed',last_error='MAX_ATTEMPTS',finished_at=?,updated_at=? WHERE id=?", this.time(), this.time(), jobId);
        fail('MAX_ATTEMPTS', 'The job exhausted its attempts.');
      }
      this.registry.assertActive(row.source_id, row.scope_id);
      const at = this.time();
      const epoch = Number(row.lease_epoch) + 1;
      this.db.run(`UPDATE source_jobs SET status='running',lease_epoch=?,lease_owner=?,lease_incarnation=?,lease_until=?,
        attempts=attempts+1,updated_at=?,finished_at=NULL,last_error=NULL WHERE id=?`, epoch, this.schedulerId, this.incarnationId, at + this.leaseMs, at, jobId);
      return { skip: false, jobId, leaseEpoch: epoch, attempts: Number(row.attempts) + 1 };
    });
  }
  async _prepareJob({ payload }) {
    const claim = this._claimJob(payload.jobId);
    if (claim.skip) return claim;
    this.claims.set(claim.jobId, claim);
    const controller = new AbortController();
    this.controllers.set(claim.jobId, controller);
    let stopped = false;
    let heartbeat = null;
    const beat = () => {
      if (stopped) return;
      try {
        this.db.run('UPDATE source_jobs SET lease_until=?,updated_at=? WHERE id=? AND status=? AND lease_epoch=? AND lease_incarnation=?', this.time() + this.leaseMs, this.time(), claim.jobId, 'running', claim.leaseEpoch, this.incarnationId);
      } catch {}
      heartbeat = setTimeout(beat, Math.max(5, Math.floor(this.leaseMs / 3)));
      heartbeat.unref?.();
    };
    beat();
    const stop = () => { stopped = true; if (heartbeat) clearTimeout(heartbeat); this.controllers.delete(claim.jobId); };
    try {
      const result = await this.fetcher.fetch(claim.jobId ? this.getJob(claim.jobId).sourceId : null, { signal: controller.signal, scheduler: { jobId: claim.jobId, leaseEpoch: claim.leaseEpoch, incarnationId: this.incarnationId } });
      return { ...claim, result, stop };
    } catch (error) {
      stop();
      throw error;
    }
  }
  _handleFailure(claim, error) {
    const at = this.time();
    const job = this.getJob(claim.jobId);
    if (!job || job.leaseEpoch !== claim.leaseEpoch || job.leaseIncarnation !== this.incarnationId) return;
    const code = String(error?.code ?? 'FETCH_FAILED').slice(0, 128);
    const cancelled = code === 'CANCELLED' || job.cancelRequested;
    if (code === 'SOURCE_OFFLINE' && job.intervalMs !== null) {
      this.db.run("UPDATE source_jobs SET status='queued',run_at=?,attempts=0,lease_owner=NULL,lease_incarnation=NULL,lease_until=NULL,last_error=?,updated_at=?,finished_at=NULL WHERE id=? AND lease_epoch=? AND lease_incarnation=?", at + Number(job.intervalMs), code, at, claim.jobId, claim.leaseEpoch, this.incarnationId);
      return;
    }
    const retryable = !cancelled && !NO_RETRY.has(code) && job.attempts < job.maxAttempts;
    const runAt = at + Math.min(this.maxRetryBackoffMs, this.retryBaseMs * (2 ** Math.max(0, job.attempts - 1)));
    this.db.run(`UPDATE source_jobs SET status=?,run_at=?,lease_owner=NULL,lease_incarnation=NULL,lease_until=NULL,
      last_error=?,updated_at=?,finished_at=? WHERE id=? AND lease_epoch=? AND lease_incarnation=?`,
      cancelled ? 'cancelled' : retryable ? 'queued' : 'failed', retryable ? runAt : job.runAtMs, code, at,
      cancelled || !retryable ? at : null, claim.jobId, claim.leaseEpoch, this.incarnationId);
  }
  _commitJob({ prepared }) {
    if (prepared.skip) return prepared;
    const stop = prepared.stop ?? (() => {});
    try {
      return this.db.transaction(() => {
        const row = this.db.get('SELECT * FROM source_jobs WHERE id=?', prepared.jobId);
        if (!row || row.status !== 'running' || Number(row.lease_epoch) !== prepared.leaseEpoch || row.lease_incarnation !== this.incarnationId || Number(row.lease_until) < this.time()) fail('STALE_JOB_LEASE', 'The scheduler job lease is stale.');
        if (row.cancel_requested === 1) {
          this.db.run("UPDATE source_jobs SET status='cancelled',last_error='CANCELLED',finished_at=?,updated_at=? WHERE id=?", this.time(), this.time(), prepared.jobId);
          return { status: 'cancelled', jobId: prepared.jobId };
        }
        const source = this.registry.assertActive(row.source_id, row.scope_id);
        const evidence = this.evidenceStore.ingest(prepared.result);
        if (this.stateStore) {
          for (const [sourceId, uri, state, at] of prepared.result.stateChanges ?? []) {
            if (sourceId !== row.source_id || typeof uri !== 'string') fail('SOURCE_STATE_MISMATCH', 'The fetch state does not belong to the committed source.');
            this.stateStore.success(sourceId, uri, state, at);
          }
          if (prepared.result.runRecord) {
            if (prepared.result.runRecord.sourceId !== row.source_id) fail('SOURCE_STATE_MISMATCH', 'The fetch run does not belong to the committed source.');
            this.stateStore.recordRun(prepared.result.runRecord);
          }
        }
        this.lastResults.set(row.id, prepared.result);
        if (this.lastResults.size > 100) this.lastResults.delete(this.lastResults.keys().next().value);
        const at = this.time();
        const result = cleanManifest({ status: 'succeeded', sourceId: row.source_id, fetchedAt: prepared.result.fetchedAt, inserted: evidence.inserted, duplicates: evidence.duplicates, fetchedItems: prepared.result.items.length, unchanged: prepared.result.unchanged ?? 0, deferred: prepared.result.deferred ?? 0, notModified: prepared.result.notModified === true });
        this.db.run("UPDATE source_jobs SET status='succeeded',lease_owner=NULL,lease_incarnation=NULL,lease_until=NULL,result_json=?,updated_at=?,finished_at=?,last_error=NULL WHERE id=? AND lease_epoch=?", safeJson(result), at, at, prepared.jobId, prepared.leaseEpoch);
        let nextRunAt = null;
        if (row.interval_ms !== null) {
          nextRunAt = at + Number(row.interval_ms);
          const nextId = 'job:' + sha256(row.source_id + '\0' + nextRunAt).slice(7, 39);
          this.db.run(`INSERT OR IGNORE INTO source_jobs
            (id,source_id,scope_id,status,run_at,interval_ms,attempts,max_attempts,command_id,created_at,updated_at)
            VALUES (?,?,?,'queued',?,?,0,?,?,?,?)`, nextId, row.source_id, row.scope_id, nextRunAt, row.interval_ms, row.max_attempts, 'source.poll:' + nextId, at, at);
        }
        this.db.run(`INSERT INTO source_checkpoints (source_id,scope_id,last_job_id,last_success_at,next_run_at,result_json)
          VALUES (?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET last_job_id=excluded.last_job_id,
          last_success_at=excluded.last_success_at,next_run_at=excluded.next_run_at,result_json=excluded.result_json`, row.source_id, source.scope, row.id, at, nextRunAt, safeJson(result));
        return result;
      });
    } finally { stop(); }
  }
  checkpoint(sourceId) {
    const row = this.db.get('SELECT * FROM source_checkpoints WHERE source_id=?', sourceId);
    return row ? { sourceId: row.source_id, scopeId: row.scope_id, lastJobId: row.last_job_id, lastSuccessAt: row.last_success_at === null ? null : nowIso(Number(row.last_success_at)), nextRunAt: row.next_run_at === null ? null : nowIso(Number(row.next_run_at)), result: parseJson(row.result_json, null) } : null;
  }
  cancel(jobId, reason = 'cancelled by caller') {
    const at = this.time();
    const job = this.getJob(requiredText(jobId, 'jobId', 256));
    if (!job) fail('JOB_NOT_FOUND', 'The scheduled job does not exist.');
    if (TERMINAL.has(job.status)) return job;
    this.db.run("UPDATE source_jobs SET cancel_requested=1,last_error='CANCELLED',updated_at=? WHERE id=?", at, jobId);
    if (job.status === 'queued') this.db.run("UPDATE source_jobs SET status='cancelled',finished_at=? WHERE id=? AND status='queued'", at, jobId);
    this.controllers.get(jobId)?.abort(new SourceError('CANCELLED', requiredText(reason, 'reason', 512)));
    return this.getJob(jobId);
  }
  retry(jobId, options = {}) {
    const job = this.getJob(jobId);
    if (!job) fail('JOB_NOT_FOUND', 'The scheduled job does not exist.');
    if (!['failed', 'cancelled'].includes(job.status)) fail('JOB_NOT_RETRYABLE', 'Only failed or cancelled jobs can be retried.');
    const at = this.time();
    const runAt = validTime(options.runAt, at, 'runAt');
    this.db.run("UPDATE source_jobs SET status='queued',run_at=?,attempts=0,cancel_requested=0,lease_owner=NULL,lease_incarnation=NULL,lease_until=NULL,last_error=NULL,finished_at=NULL,updated_at=? WHERE id=?", runAt, at, jobId);
    return this.getJob(jobId);
  }
  start() {
    if (this.closed) fail('SCHEDULER_CLOSED', 'The scheduler is closed.');
    if (this.started) return;
    this.started = true;
    const tick = async () => {
      if (!this.started) return;
      try { await this.runDue(); } catch {}
      if (!this.started) return;
      this.timer = setTimeout(tick, this.tickMs);
      this.timer.unref?.();
    };
    this.timer = setTimeout(tick, 0);
    this.timer.unref?.();
  }
  async stop() {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const controller of this.controllers.values()) controller.abort(new SourceError('CANCELLED', 'The scheduler stopped.'));
    await Promise.allSettled([...this.inFlight]);
  }
  async close() {
    if (this.closed) return;
    await this.stop();
    this.closed = true;
    if (this.ownsWriter) await this.writer.close();
    if (this.ownsDatabase) this.db.close();
  }
}

export function createPersistentScheduler(options) { return new PersistentScheduler(options); }
