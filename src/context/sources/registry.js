import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { assertFileSourceRoot, isIncompleteFile, isSensitiveRelativePath, pathsRepresentSameTarget, recommendedFileDirectories } from '../file-access-policy.ts';
import { SourceCloudGrantController } from '../source-cloud-grants.ts';
import { SourceError, cleanManifest, containsPath, databaseAdapter, excluded, fail, globRegExp, id, nowIso, openSourceDatabase, parseJson, publicUrl, rejectSecrets, requiredText, safeInteger, safeJson, scopeId, validTime } from './common.js';

const TYPES = new Set(['file', 'web', 'rss', 'github']);
const MODES = new Set(['manual', 'poll', 'disabled']);
const DEFAULT_LIMITS = Object.freeze({ maxBytes: 5_000_000, maxTotalBytes: 25_000_000, maxFiles: 1000, maxConcurrency: 2, timeoutMs: 10_000, maxAttempts: 3, retryBaseMs: 100, circuitFailures: 5, circuitCooldownMs: 30_000 });

function limits(value = {}) {
  if (typeof value !== 'object' || Array.isArray(value)) fail('INVALID_SOURCE', 'limits must be an object.');
  return {
    maxBytes: safeInteger(value.maxBytes, DEFAULT_LIMITS.maxBytes, 'maxBytes', 1, 100_000_000),
    maxTotalBytes: safeInteger(value.maxTotalBytes, DEFAULT_LIMITS.maxTotalBytes, 'maxTotalBytes', 1, 500_000_000),
    maxFiles: safeInteger(value.maxFiles, DEFAULT_LIMITS.maxFiles, 'maxFiles', 1, 100_000),
    maxConcurrency: safeInteger(value.maxConcurrency, DEFAULT_LIMITS.maxConcurrency, 'maxConcurrency', 1, 32),
    timeoutMs: safeInteger(value.timeoutMs, DEFAULT_LIMITS.timeoutMs, 'timeoutMs', 1, 120_000),
    maxAttempts: safeInteger(value.maxAttempts, DEFAULT_LIMITS.maxAttempts, 'maxAttempts', 1, 10),
    retryBaseMs: safeInteger(value.retryBaseMs, DEFAULT_LIMITS.retryBaseMs, 'retryBaseMs', 0, 60_000),
    circuitFailures: safeInteger(value.circuitFailures, DEFAULT_LIMITS.circuitFailures, 'circuitFailures', 1, 100),
    circuitCooldownMs: safeInteger(value.circuitCooldownMs, DEFAULT_LIMITS.circuitCooldownMs, 'circuitCooldownMs', 1, 3_600_000),
  };
}
function exclusions(value = []) {
  if (!Array.isArray(value) || value.length > 100) fail('INVALID_SOURCE', 'exclude must be a bounded pattern array.');
  return [...new Set(value.map(pattern => { globRegExp(pattern); return pattern; }))];
}
function normalizeConfig(input, homeDirectory) {
  const type = requiredText(input.type, 'type', 32);
  if (!TYPES.has(type)) fail('UNSUPPORTED_SOURCE', 'Unsupported source type.');
  const config = { type };
  if (type === 'file') {
    const root = requiredText(input.root ?? input.path, 'root', 4096);
    let resolved;
    try { resolved = realpathSync(path.resolve(root)); } catch { fail('SOURCE_NOT_FOUND', 'The authorized directory does not exist.'); }
    if (!statSync(resolved).isDirectory()) fail('INVALID_SOURCE', 'A file source root must be a directory.');
    if (input.access !== undefined && input.access !== 'read-only') fail('WRITE_FORBIDDEN', 'File sources are read-only.');
    if (input.allowCloudUpload === true) fail('CLOUD_UPLOAD_FORBIDDEN', 'Local directory authorization never implies cloud upload.');
    const authorization = assertFileSourceRoot(resolved, { homeDirectory, includeSensitive: input.includeSensitive === true });
    config.root = authorization.path;
    config.access = authorization.access;
    config.allowCloudUpload = authorization.allowCloudUpload;
    if (input.processingPolicy !== undefined && !['local-only', 'remote-authorized'].includes(input.processingPolicy)) fail('REMOTE_PROCESSING_FORBIDDEN', 'Unknown file processing policy.');
    config.processingPolicy = input.processingPolicy ?? 'local-only';
    if (authorization.includeSensitive) config.includeSensitive = true;
  } else if (type === 'web' || type === 'rss') {
    config.url = publicUrl(input.url, 'url', input.allowPrivateNetwork === true).href;
  } else {
    const repo = requiredText(input.repo, 'repo', 201);
    const match = /^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)$/u.exec(repo);
    if (!match) fail('INVALID_SOURCE', 'repo must use owner/name form.');
    config.repo = match[1] + '/' + match[2];
    const sourcePath = String(input.path ?? '').replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '');
    if (sourcePath.split('/').some(part => part === '..' || part === '.')) fail('PATH_TRAVERSAL', 'GitHub source path is invalid.');
    config.path = sourcePath;
    config.ref = requiredText(input.ref ?? 'main', 'ref', 200);
    config.apiBaseUrl = publicUrl(input.apiBaseUrl ?? 'https://api.github.com', 'apiBaseUrl', input.allowPrivateNetwork === true).origin;
  }
  if (input.allowPrivateNetwork === true) config.allowPrivateNetwork = true;
  if (input.allowSameOriginRedirects === true) config.allowSameOriginRedirects = true;
  return config;
}
function rowToRecord(row, now) {
  if (!row) return null;
  const config = parseJson(row.config_json, {});
  return {
    id: row.id, type: row.type, scope: row.scope_id, mode: row.mode,
    status: row.status, exclude: parseJson(row.exclude_json, []), limits: parseJson(row.limits_json, {}),
    config, location: config.root ?? config.url ?? config.repo ?? null,
    pollIntervalMs: row.poll_interval_ms === null ? null : Number(row.poll_interval_ms),
    createdAt: nowIso(Number(row.created_at)), updatedAt: nowIso(Number(row.updated_at)),
    revokedAt: row.revoked_at === null ? null : nowIso(Number(row.revoked_at)),
    deletionReason: row.deletion_reason ?? null,
    active: row.status === 'active' && row.mode !== 'disabled',
    now: nowIso(now),
  };
}

export class SourceRegistry {
  constructor(options = {}) {
    this.now = options.now ?? Date.now;
    this.homeDirectory = options.homeDirectory ?? process.env.AGENTOS_RECOMMENDED_HOME ?? os.homedir();
    this.scheduler = options.scheduler ?? null;
    this.caseSensitive = options.caseSensitive;
    this.unicodeInsensitive = options.unicodeInsensitive;
    this.knowledgeProjection = options.knowledgeProjection ?? null;
    this.cloudController = options.cloudController ?? new SourceCloudGrantController({ registry: this, authority: options.cloudAuthority, principal: options.cloudPrincipal });
    this.watcher = options.watcher ?? null;
    this.db = options.database ? databaseAdapter(options.database) : options.dbPath ? openSourceDatabase(options.dbPath) : null;
    this.ownsDatabase = Boolean(!options.database && this.db);
    this.evidenceStore = options.evidenceStore ?? null;
    this.activeOperations = new Map();
    this.waiters = new Map();
    this.db?.exec(`CREATE TABLE IF NOT EXISTS source_registry_sources (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, scope_id TEXT NOT NULL, mode TEXT NOT NULL,
      status TEXT NOT NULL, config_json TEXT NOT NULL, exclude_json TEXT NOT NULL, limits_json TEXT NOT NULL,
      poll_interval_ms INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      revoked_at INTEGER, deletion_reason TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS source_cloud_grants (
      source_id TEXT NOT NULL, content_digest TEXT NOT NULL, nonce TEXT NOT NULL,
      created_at INTEGER NOT NULL, consumed_at INTEGER, principal_digest TEXT,
      PRIMARY KEY(source_id,content_digest)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS source_cloud_grants_nonce ON source_cloud_grants(nonce,consumed_at);`);
    if (this.db) {
      const columns = this.db.all('PRAGMA table_info(source_cloud_grants)').map(row => row.name)
      if (!columns.includes('principal_digest')) this.db.exec('ALTER TABLE source_cloud_grants ADD COLUMN principal_digest TEXT')
    }
  }
  time() { return validTime(this.now(), undefined, 'now'); }
  attachEvidenceStore(store) { this.evidenceStore = store; }
  register(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_SOURCE', 'A source definition is required.');
    rejectSecrets(input);
    const scope = scopeId(input.scope ?? input.scopeId);
    const mode = input.mode ?? 'manual';
    if (!MODES.has(mode)) fail('INVALID_SOURCE_MODE', 'mode must be manual, poll, or disabled.');
    const config = normalizeConfig(input, this.homeDirectory);
    const at = this.time();
    const pollIntervalMs = mode === 'poll' ? safeInteger(input.pollIntervalMs, 300_000, 'pollIntervalMs', 100, 31_536_000_000) : null;
    const record = {
      id: input.id ? requiredText(input.id, 'id', 256) : id('source'), type: config.type, scope, mode,
      status: 'active', config, exclude: exclusions(input.exclude), limits: limits(input.limits), pollIntervalMs,
      createdAt: at, updatedAt: at,
    };
    if (this.db) {
      if (this.get(record.id)) fail('SOURCE_EXISTS', 'The source id is already registered.');
      this.db.run(`INSERT INTO source_registry_sources
        (id,type,scope_id,mode,status,config_json,exclude_json,limits_json,poll_interval_ms,created_at,updated_at)
        VALUES (?,?,?,?,'active',?,?,?,?,?,?)`, record.id, record.type, scope, mode, safeJson(record.config), safeJson(record.exclude), safeJson(record.limits), pollIntervalMs, at, at);
    } else {
      this.sources ??= new Map();
      if (this.sources.has(record.id)) fail('SOURCE_EXISTS', 'The source id is already registered.');
      this.sources.set(record.id, record);
    }
    this.watcher?.watchSource?.(record.id);
    return this.get(record.id);
  }
  get(sourceId) {
    if (this.db) return rowToRecord(this.db.get('SELECT * FROM source_registry_sources WHERE id=?', sourceId), this.time());
    const source = this.sources?.get(sourceId);
    if (!source) return null;
    return rowToRecord({ id: source.id, type: source.type, scope_id: source.scope, mode: source.mode, status: source.status, config_json: safeJson(source.config), exclude_json: safeJson(source.exclude), limits_json: safeJson(source.limits), poll_interval_ms: source.pollIntervalMs, created_at: source.createdAt, updated_at: source.updatedAt, revoked_at: source.revokedAt ?? null, deletion_reason: source.deletionReason ?? null }, this.time());
  }
  require(sourceId, expectedScope) {
    const source = this.get(requiredText(sourceId, 'sourceId', 256));
    if (!source) fail('SOURCE_NOT_FOUND', 'The source is not registered.');
    if (expectedScope !== undefined && source.scope !== scopeId(expectedScope)) fail('SCOPE_FORBIDDEN', 'The source belongs to another scope.');
    return source;
  }
  assertActive(sourceId, expectedScope) {
    const source = this.require(sourceId, expectedScope);
    if (source.status !== 'active') fail(source.status === 'deleted' ? 'SOURCE_DELETED' : 'SOURCE_REVOKED', 'The source no longer has collection authorization.');
    if (source.mode === 'disabled') fail('SOURCE_DISABLED', 'The source is disabled.');
    return source;
  }
  list(filter = {}) {
    const expectedScope = filter.scope ?? filter.scopeId;
    let rows;
    if (this.db) rows = expectedScope ? this.db.all('SELECT * FROM source_registry_sources WHERE scope_id=? ORDER BY id', scopeId(expectedScope)) : this.db.all('SELECT * FROM source_registry_sources ORDER BY id');
    else rows = [...(this.sources?.values() ?? [])].filter(source => !expectedScope || source.scope === expectedScope).map(source => ({ id: source.id, type: source.type, scope_id: source.scope, mode: source.mode, status: source.status, config_json: safeJson(source.config), exclude_json: safeJson(source.exclude), limits_json: safeJson(source.limits), poll_interval_ms: source.pollIntervalMs, created_at: source.createdAt, updated_at: source.updatedAt, revoked_at: source.revokedAt ?? null, deletion_reason: source.deletionReason ?? null }));
    return rows.map(row => cleanManifest(rowToRecord(row, this.time())));
  }
  manifest(sourceId) { return cleanManifest(this.require(sourceId)); }
  configure(sourceId, patch = {}) {
    rejectSecrets(patch);
    const current = this.require(sourceId);
    const at = this.time();
    const mode = patch.mode ?? current.mode;
    if (!MODES.has(mode)) fail('INVALID_SOURCE_MODE', 'mode is invalid.');
    const exclude = patch.exclude === undefined ? current.exclude : exclusions(patch.exclude);
    const nextLimits = limits({ ...current.limits, ...(patch.limits ?? {}) });
    const pollIntervalMs = mode === 'poll' ? safeInteger(patch.pollIntervalMs, current.pollIntervalMs ?? 300_000, 'pollIntervalMs', 100, 31_536_000_000) : null;
    if (this.db) this.db.run('UPDATE source_registry_sources SET mode=?,exclude_json=?,limits_json=?,poll_interval_ms=?,updated_at=? WHERE id=?', mode, safeJson(exclude), safeJson(nextLimits), pollIntervalMs, at, sourceId);
    else Object.assign(this.sources.get(sourceId), { mode, exclude, limits: nextLimits, pollIntervalMs, updatedAt: at });
    return this.get(sourceId);
  }
  assertPath(sourceId, candidate) {
    const source = this.assertActive(sourceId);
    if (source.type !== 'file') fail('SOURCE_TYPE_MISMATCH', 'The source is not a file source.');
    const absolute = path.resolve(candidate);
    let canonical;
    try { canonical = realpathSync(absolute); } catch {
      if (path.resolve(absolute) === path.resolve(source.config.root)) fail('SOURCE_OFFLINE', 'The authorized directory is unavailable.', { retryable: true });
      fail('SOURCE_NOT_FOUND', 'The authorized file no longer exists.');
    }
    if (!containsPath(source.config.root, canonical)) fail('PATH_FORBIDDEN', 'A symlink escapes the authorized directory.');
    const relative = path.relative(source.config.root, canonical);
    if (relative && excluded(relative, source.exclude)) fail('PATH_EXCLUDED', 'The path is excluded by source policy.');
    if (relative && source.config.includeSensitive !== true && isSensitiveRelativePath(relative)) fail('SENSITIVE_PATH_EXCLUDED', 'Sensitive files are excluded by default.');
    if (relative && isIncompleteFile(relative)) fail('INCOMPLETE_FILE', 'Temporary or incomplete files are not collected.');
    return { source, path: canonical, relativePath: relative.split(path.sep).join('/') };
  }
  updateCloudConfig(sourceId, values) {
    const source = this.get(sourceId)
    const config = { ...source.config, ...values }
    if (this.db) this.db.run('UPDATE source_registry_sources SET config_json=? WHERE id=?', safeJson(config), sourceId)
    else this.sources.get(sourceId).config = config
    return config
  }
  async grantCloudProcessing(input) { return this.cloudController.grant(input) }
  async authorizeCloudEmbedding(input) { return this.cloudController.authorize(input) }
  async consumeCloudEmbedding(input) { return this.cloudController.consume(input) }
  recommendDirectories(expectedScope) {
    const scope = scopeId(expectedScope)
    return recommendedFileDirectories({ homeDirectory: this.homeDirectory, grants: this.list({ scope }), caseSensitive: this.caseSensitive, unicodeInsensitive: this.unicodeInsensitive })
  }
  grantRecommendedDirectory(expectedScope, directoryId) {
    const scope = scopeId(expectedScope)
    const recommendation = this.recommendDirectories(scope).items.find(item => item.id === requiredText(directoryId, 'directoryId', 64))
    if (!recommendation) fail('SOURCE_NOT_FOUND', 'The recommended directory is unavailable.')
    if (!recommendation.exists) fail('SOURCE_NOT_FOUND', 'The recommended directory does not exist.')
    const existing = this.list({ scope }).find(item => item.type === 'file' && pathsRepresentSameTarget(item.config.root, recommendation.path, { caseSensitive: this.caseSensitive, unicodeInsensitive: this.unicodeInsensitive }))
    if (existing?.status === 'active') return existing
    return this.register({ type: 'file', root: recommendation.path, scope, mode: 'poll', pollIntervalMs: 300_000 })
  }
  revokeDirectory(sourceId, expectedScope) {
    const source = this.require(sourceId, expectedScope)
    if (source.type !== 'file') fail('SOURCE_TYPE_MISMATCH', 'Only file source authorization can be revoked here.')
    return this.deactivate(sourceId, 'revoked', 'Directory authorization revoked by the user')
  }
  assertUrl(sourceId, value, operation = 'resource') {
    const source = this.assertActive(sourceId);
    const target = publicUrl(value, 'resource URL', source.config.allowPrivateNetwork === true);
    if (source.type === 'web' || source.type === 'rss') {
      const authorized = new URL(source.config.url);
      if (target.origin !== authorized.origin) fail('URL_FORBIDDEN', 'The URL origin is not authorized.');
      if (operation === 'robots') {
        if (target.pathname !== '/robots.txt') fail('URL_FORBIDDEN', 'Only the origin robots.txt is authorized for this operation.');
      } else if (operation !== 'redirect' || source.config.allowSameOriginRedirects !== true) {
        if (target.href !== authorized.href) fail('URL_FORBIDDEN', 'Only the explicitly authorized URL may be fetched.');
      }
    } else if (source.type === 'github') {
      const base = new URL(source.config.apiBaseUrl);
      const prefix = '/repos/' + source.config.repo + '/';
      if (target.origin !== base.origin || !target.pathname.startsWith(prefix)) fail('URL_FORBIDDEN', 'The GitHub URL is outside the authorized repository.');
      const suffix = target.pathname.slice(prefix.length);
      if (suffix.startsWith('contents/')) {
        const requested = decodeURIComponent(suffix.slice('contents/'.length)).replace(/^\/+|\/+$/gu, '');
        if (source.config.path && requested && requested !== source.config.path && !requested.startsWith(source.config.path + '/')) fail('PATH_FORBIDDEN', 'The GitHub path is outside the authorized path.');
        if (requested.split('/').some(part => part === '..')) fail('PATH_TRAVERSAL', 'The GitHub path is invalid.');
        if (requested && excluded(requested, source.exclude)) fail('PATH_EXCLUDED', 'The GitHub path is excluded.');
      }
    } else fail('SOURCE_TYPE_MISMATCH', 'The source does not support URLs.');
    return { source, url: target };
  }
  async acquire(sourceId, options = {}) {
    const source = this.assertActive(sourceId, options.scope);
    const active = this.activeOperations.get(sourceId) ?? 0;
    if (active < source.limits.maxConcurrency) {
      this.activeOperations.set(sourceId, active + 1);
      return () => this.release(sourceId);
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal: options.signal, aborted: null };
      waiter.aborted = () => { reject(new SourceError('CANCELLED', 'Waiting for source concurrency was cancelled.')); };
      options.signal?.addEventListener('abort', waiter.aborted, { once: true });
      const queue = this.waiters.get(sourceId) ?? [];
      queue.push(waiter); this.waiters.set(sourceId, queue);
    });
  }
  release(sourceId) {
    const queue = this.waiters.get(sourceId) ?? [];
    while (queue.length) {
      const waiter = queue.shift();
      waiter.signal?.removeEventListener('abort', waiter.aborted);
      if (waiter.signal?.aborted) continue;
      try { this.assertActive(sourceId); waiter.resolve(() => this.release(sourceId)); return; } catch (error) { waiter.reject(error); }
    }
    this.activeOperations.set(sourceId, Math.max(0, (this.activeOperations.get(sourceId) ?? 1) - 1));
  }
  async run(sourceId, operation, options = {}) {
    const release = await this.acquire(sourceId, options);
    try { return await operation(this.assertActive(sourceId, options.scope)); }
    finally { release(); }
  }
  revoke(sourceId, reason = 'authorization revoked') { return this.deactivate(sourceId, 'revoked', reason); }
  remove(sourceId, reason = 'source deleted') { return this.deactivate(sourceId, 'deleted', reason); }
  purgeBestEffort(source, reason, at) {
    try {
      return { purgePlan: this.evidenceStore?.planSourcePurge({ sourceId: source.id, scope: source.scope, reason, knownAt: at }) ?? null, purgeError: null };
    } catch (error) {
      return { purgePlan: null, purgeError: { code: String(error?.code ?? 'PURGE_FAILED').slice(0, 128) } };
    }
  }
  recoverPurges() {
    return this.list().filter(source => source.status === 'revoked' || source.status === 'deleted').map(source => {
      try { this.knowledgeProjection?.revokeSource?.(source.id); }
      catch (error) { this.projectionRevocationError = error?.code ?? 'PROJECTION_REVOKE_FAILED'; }
      return { sourceId: source.id, ...this.purgeBestEffort(source, source.deletionReason ?? 'source authorization revoked', this.time()) };
    });
  }
  deactivate(sourceId, status, reason) {
    const source = this.require(sourceId);
    const at = this.time();
    const message = requiredText(reason, 'reason', 512);
    const sameStatus = source.status === 'deleted' || source.status === status;
    const apply = () => {
      if (!sameStatus) {
        if (this.db) this.db.run('UPDATE source_registry_sources SET status=?,revoked_at=?,deletion_reason=?,updated_at=? WHERE id=?', status, at, message, at, sourceId);
        else Object.assign(this.sources.get(sourceId), { status, revokedAt: at, deletionReason: message, updatedAt: at });
      }
      const queue = this.waiters.get(sourceId) ?? [];
      this.waiters.set(sourceId, []);
      for (const waiter of queue) waiter.reject(new SourceError('SOURCE_REVOKED', 'The source authorization changed while waiting.'));
      return { source: this.get(sourceId) };
    };
    let result;
    if (this.db?.transaction) result = this.db.transaction(apply);
    else {
      const previous = this.sources?.get(sourceId) ? { ...this.sources.get(sourceId) } : null;
      try { result = apply(); }
      catch (error) { if (previous) this.sources.set(sourceId, previous); throw error; }
    }
    try { this.cloudController?.revokeSource?.(sourceId); }
    catch (error) { this.cloudRevocationError = error?.code ?? 'CLOUD_REVOKE_FAILED'; }
    try { this.knowledgeProjection?.revokeSource?.(sourceId); }
    catch (error) { this.projectionRevocationError = error?.code ?? 'PROJECTION_REVOKE_FAILED'; }
    this.scheduler?.cancelSource?.(sourceId, status === 'deleted' ? 'SOURCE_DELETED' : 'SOURCE_REVOKED');
    this.watcher?.unwatch?.(sourceId);
    return { ...result, ...this.purgeBestEffort(result.source, message, at) };
  }
  close() { if (this.ownsDatabase) this.db.close(); }
}

export function createSourceRegistry(options) { return new SourceRegistry(options); }
export { DEFAULT_LIMITS as DEFAULT_SOURCE_LIMITS };
