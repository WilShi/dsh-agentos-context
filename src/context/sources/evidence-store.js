import { Buffer } from 'node:buffer';
import { SourceError, buffer, canonical, cleanManifest, databaseAdapter, fail, id, immutable, nowIso, openSourceDatabase, parseJson, requiredText, safeInteger, safeJson, scopeId, sha256, validTime } from './common.js';

const DDL = `
CREATE TABLE IF NOT EXISTS evidence_blobs (
  hash TEXT PRIMARY KEY, bytes BLOB NOT NULL, size INTEGER NOT NULL, media_type TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS evidence_items (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, scope_id TEXT NOT NULL, uri TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(source_id,uri)
) STRICT;
CREATE TABLE IF NOT EXISTS evidence_revisions (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL, source_id TEXT NOT NULL, scope_id TEXT NOT NULL, uri TEXT NOT NULL,
  revision INTEGER NOT NULL, raw_hash TEXT NOT NULL, parsed_hash TEXT, ocr_hash TEXT, metadata_hash TEXT NOT NULL,
  known_at INTEGER NOT NULL, valid_from INTEGER, valid_to INTEGER, etag TEXT, last_modified TEXT,
  record_json TEXT NOT NULL, UNIQUE(item_id,revision),
  FOREIGN KEY(item_id) REFERENCES evidence_items(id), FOREIGN KEY(raw_hash) REFERENCES evidence_blobs(hash)
) STRICT;
CREATE INDEX IF NOT EXISTS evidence_revisions_source ON evidence_revisions(source_id,scope_id,uri,known_at,revision);
CREATE INDEX IF NOT EXISTS evidence_revisions_bitemporal ON evidence_revisions(scope_id,known_at,valid_from,valid_to);
CREATE TABLE IF NOT EXISTS evidence_assets (
  id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, kind TEXT NOT NULL, blob_hash TEXT NOT NULL,
  name TEXT, record_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(revision_id,kind,blob_hash,name), FOREIGN KEY(revision_id) REFERENCES evidence_revisions(id),
  FOREIGN KEY(blob_hash) REFERENCES evidence_blobs(hash)
) STRICT;
CREATE INDEX IF NOT EXISTS evidence_assets_revision ON evidence_assets(revision_id,kind);
CREATE TABLE IF NOT EXISTS evidence_lineage (
  id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, parent_revision_id TEXT, source_id TEXT NOT NULL,
  source_uri TEXT NOT NULL, relation TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(revision_id,parent_revision_id,relation), FOREIGN KEY(revision_id) REFERENCES evidence_revisions(id)
) STRICT;
CREATE TABLE IF NOT EXISTS evidence_tombstones (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL, revision_id TEXT, source_id TEXT NOT NULL, scope_id TEXT NOT NULL,
  known_at INTEGER NOT NULL, valid_from INTEGER, valid_to INTEGER, reason TEXT NOT NULL, record_json TEXT NOT NULL,
  FOREIGN KEY(item_id) REFERENCES evidence_items(id)
) STRICT;
CREATE INDEX IF NOT EXISTS evidence_tombstones_item ON evidence_tombstones(item_id,known_at);
CREATE TABLE IF NOT EXISTS evidence_purge_plans (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, scope_id TEXT NOT NULL, reason TEXT NOT NULL,
  status TEXT NOT NULL, created_at INTEGER NOT NULL, completed_at INTEGER, receipt_json TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS evidence_purge_source ON evidence_purge_plans(source_id,created_at);
CREATE TABLE IF NOT EXISTS evidence_purge_items (
  plan_id TEXT NOT NULL, revision_id TEXT NOT NULL, item_id TEXT NOT NULL, scope_id TEXT NOT NULL,
  uri TEXT NOT NULL, raw_hash TEXT NOT NULL, derived_json TEXT NOT NULL, action TEXT NOT NULL,
  PRIMARY KEY(plan_id,revision_id), FOREIGN KEY(plan_id) REFERENCES evidence_purge_plans(id)
) STRICT;
`;

function timeOrNull(value, field) { return value === undefined || value === null ? null : validTime(value, undefined, field); }
function rowTime(value) { return value === null || value === undefined ? null : Number(value); }
function normalizeMediaType(value) {
  const type = typeof value === 'string' && value.trim() ? value.split(';', 1)[0].trim().toLowerCase() : 'application/octet-stream';
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(type) || type.length > 128) fail('INVALID_CONTENT', 'The media type is invalid.');
  return type;
}
function assetRecord(row) {
  return { id: row.id, revisionId: row.revision_id, kind: row.kind, blobHash: row.blob_hash, name: row.name, metadata: parseJson(row.record_json, {}), createdAt: nowIso(Number(row.created_at)) };
}

export class EvidenceStore {
  constructor(options = {}) {
    this.db = options.database ? databaseAdapter(options.database) : openSourceDatabase(options.dbPath ?? ':memory:');
    this.ownsDatabase = !options.database;
    this.now = options.now ?? Date.now;
    this.maxBlobBytes = safeInteger(options.maxBlobBytes, 100_000_000, 'maxBlobBytes', 1, 1_000_000_000);
    this.registry = options.registry ?? null;
    this.db.exec(DDL);
    for (const [table, keys] of [
      ['evidence_blobs', ['hash']], ['evidence_items', ['id']], ['evidence_revisions', ['id']],
      ['evidence_assets', ['id']], ['evidence_lineage', ['id']], ['evidence_tombstones', ['id']],
    ]) immutable(this.db, table, keys);
    this.registry?.attachEvidenceStore?.(this);
  }
  time(value) { return validTime(value, this.now(), 'knownAt'); }
  attachRegistry(registry) { this.registry = registry; registry.attachEvidenceStore?.(this); }
  putBlob(content, mediaType = 'application/octet-stream', knownAt) {
    const bytes = buffer(content);
    if (bytes.length > this.maxBlobBytes) fail('RESOURCE_LIMIT', 'The evidence blob exceeds the configured limit.');
    const hash = sha256(bytes);
    const existing = this.db.get('SELECT hash,bytes,size FROM evidence_blobs WHERE hash=?', hash);
    if (existing) {
      if (Number(existing.size) !== bytes.length || !Buffer.from(existing.bytes).equals(bytes)) fail('HASH_COLLISION', 'A content hash collision was detected.');
      return { hash, size: bytes.length, duplicate: true };
    }
    const at = this.time(knownAt);
    this.db.run('INSERT INTO evidence_blobs (hash,bytes,size,media_type,created_at) VALUES (?,?,?,?,?)', hash, bytes, bytes.length, normalizeMediaType(mediaType), at);
    return { hash, size: bytes.length, duplicate: false };
  }
  readBlob(hash) {
    requiredText(hash, 'hash', 128);
    const row = this.db.get('SELECT * FROM evidence_blobs WHERE hash=?', hash);
    if (!row) return null;
    return { hash: row.hash, content: Buffer.from(row.bytes), size: Number(row.size), mediaType: row.media_type, createdAt: nowIso(Number(row.created_at)) };
  }
  putRevision(input) {
    if (!input || typeof input !== 'object') fail('INVALID_EVIDENCE', 'An evidence revision is required.');
    const sourceId = requiredText(input.sourceId, 'sourceId', 256);
    const scope = scopeId(input.scope ?? input.scopeId);
    const uri = requiredText(input.uri, 'uri', 8192);
    this.registry?.assertActive(sourceId, scope);
    if (input.rawHash === undefined && input.raw === undefined && input.content === undefined) fail('INVALID_EVIDENCE', 'Raw evidence content is required.');
    const at = this.time(input.knownAt);
    const validFrom = timeOrNull(input.validFrom, 'validFrom');
    const validTo = timeOrNull(input.validTo, 'validTo');
    if (validTo !== null && (validFrom === null || validFrom >= validTo)) fail('INVALID_TIME', 'validTo must be later than validFrom.');
    const raw = input.rawHash === undefined ? buffer(input.raw ?? input.content) : null;
    if (raw && raw.length > this.maxBlobBytes) fail('RESOURCE_LIMIT', 'The raw evidence exceeds the configured limit.');
    const mediaType = normalizeMediaType(input.mimeType ?? input.mediaType);
    const parsedText = input.parsedText === undefined || input.parsedText === null
      ? (mediaType.startsWith('text/') && raw ? raw.toString('utf8') : null) : String(input.parsedText);
    const ocrText = input.ocrText === undefined || input.ocrText === null ? null : String(input.ocrText);
    const metadata = cleanManifest(input.metadata ?? {});
    safeJson(metadata);
    const images = input.images === undefined ? [] : input.images;
    if (!Array.isArray(images) || images.length > 1000) fail('INVALID_EVIDENCE', 'images must be a bounded array.');
    return this.db.transaction(() => {
      const itemId = 'item:' + sha256(sourceId + '\0' + uri).slice(7);
      let item = this.db.get('SELECT * FROM evidence_items WHERE id=?', itemId);
      if (item && item.scope_id !== scope) fail('SCOPE_FORBIDDEN', 'The evidence item scope is immutable.');
      if (!item) {
        this.db.run('INSERT INTO evidence_items (id,source_id,scope_id,uri,created_at) VALUES (?,?,?,?,?)', itemId, sourceId, scope, uri, at);
        item = this.db.get('SELECT * FROM evidence_items WHERE id=?', itemId);
      }
      const rawBlob = input.rawHash === undefined ? this.putBlob(raw, mediaType, at) : { hash: requiredText(input.rawHash, 'rawHash', 128) };
      if (!this.db.get('SELECT hash FROM evidence_blobs WHERE hash=?', rawBlob.hash)) fail('INVALID_EVIDENCE', 'rawHash does not identify a stored blob.');
      const parsedBlob = parsedText === null ? null : this.putBlob(Buffer.from(parsedText, 'utf8'), 'text/plain', at);
      const ocrBlob = ocrText === null ? null : this.putBlob(Buffer.from(ocrText, 'utf8'), 'text/plain', at);
      const metadataBytes = Buffer.from(safeJson(canonical(metadata)), 'utf8');
      const metadataBlob = this.putBlob(metadataBytes, 'application/json', at);
      const preparedImages = images.map(image => {
        const imageBytes = buffer(image.content ?? image.data);
        if (imageBytes.length > this.maxBlobBytes) fail('RESOURCE_LIMIT', 'An image exceeds the configured limit.');
        const imageBlob = this.putBlob(imageBytes, image.mimeType ?? 'application/octet-stream', at);
        return { hash: imageBlob.hash, name: image.name ?? null, metadata: cleanManifest(image.metadata ?? {}) };
      });
      if (mediaType.startsWith('image/') && !preparedImages.length) preparedImages.push({ hash: rawBlob.hash, name: input.name ?? null, metadata: {} });
      const imageOrder = (left, right) => left.hash.localeCompare(right.hash) || String(left.name).localeCompare(String(right.name));
      const imageIdentity = canonical([...preparedImages].sort(imageOrder));
      const latest = this.db.get('SELECT * FROM evidence_revisions WHERE item_id=? ORDER BY revision DESC LIMIT 1', itemId);
      const latestImages = latest ? this.getRevision(latest.id).assets.filter(asset => asset.kind === 'image').map(asset => ({ hash: asset.blobHash, name: asset.name, metadata: asset.metadata })).sort(imageOrder) : [];
      if (latest && latest.raw_hash === rawBlob.hash && latest.parsed_hash === (parsedBlob?.hash ?? null) && latest.ocr_hash === (ocrBlob?.hash ?? null)
        && latest.metadata_hash === metadataBlob.hash && rowTime(latest.valid_from) === validFrom && rowTime(latest.valid_to) === validTo
        && safeJson(imageIdentity) === safeJson(canonical(latestImages))) {
        return { ...this.getRevision(latest.id), duplicate: true };
      }
      const revision = latest ? Number(latest.revision) + 1 : 1;
      const identity = canonical({ itemId, revision, rawHash: rawBlob.hash, parsedHash: parsedBlob?.hash ?? null, ocrHash: ocrBlob?.hash ?? null, metadataHash: metadataBlob.hash, images: imageIdentity, knownAt: at, validFrom, validTo });
      const revisionId = 'revision:' + sha256(safeJson(identity)).slice(7);
      const record = {
        schemaVersion: 'evidence/v1', id: revisionId, itemId, sourceId, scopeId: scope, uri, revision,
        rawHash: rawBlob.hash, parsedHash: parsedBlob?.hash ?? null, ocrHash: ocrBlob?.hash ?? null, metadataHash: metadataBlob.hash,
        mimeType: mediaType, knownAt: nowIso(at), validFrom: validFrom === null ? null : nowIso(validFrom), validTo: validTo === null ? null : nowIso(validTo),
        etag: input.etag ?? null, lastModified: input.lastModified ?? null, metadata,
      };
      this.db.run(`INSERT INTO evidence_revisions
        (id,item_id,source_id,scope_id,uri,revision,raw_hash,parsed_hash,ocr_hash,metadata_hash,known_at,valid_from,valid_to,etag,last_modified,record_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, revisionId, itemId, sourceId, scope, uri, revision, rawBlob.hash,
        parsedBlob?.hash ?? null, ocrBlob?.hash ?? null, metadataBlob.hash, at, validFrom, validTo, input.etag ?? null, input.lastModified ?? null, safeJson(record));
      const addAsset = (kind, blobHash, name, assetMetadata = {}) => {
        if (!blobHash) return;
        this.db.run('INSERT INTO evidence_assets (id,revision_id,kind,blob_hash,name,record_json,created_at) VALUES (?,?,?,?,?,?,?)',
          id('asset'), revisionId, kind, blobHash, name ?? null, safeJson(cleanManifest(assetMetadata)), at);
        this.db.run('INSERT INTO evidence_lineage (id,revision_id,parent_revision_id,source_id,source_uri,relation,created_at) VALUES (?,?,?,?,?,?,?)',
          id('lineage'), revisionId, latest?.id ?? null, sourceId, uri, kind === 'image' ? 'image-derived-from-raw' : kind + '-derived-from-raw', at);
      };
      addAsset('parsed-text', parsedBlob?.hash, null);
      addAsset('ocr-text', ocrBlob?.hash, null);
      addAsset('metadata', metadataBlob.hash, null);
      for (const image of preparedImages) addAsset('image', image.hash, image.name, image.metadata);
      if (!latest) this.db.run('INSERT INTO evidence_lineage (id,revision_id,parent_revision_id,source_id,source_uri,relation,created_at) VALUES (?,?,?,?,?,?,?)', id('lineage'), revisionId, null, sourceId, uri, 'collected-from-source', at);
      else this.db.run('INSERT INTO evidence_lineage (id,revision_id,parent_revision_id,source_id,source_uri,relation,created_at) VALUES (?,?,?,?,?,?,?)', id('lineage'), revisionId, latest.id, sourceId, uri, 'immutable-successor', at);
      return { ...this.getRevision(revisionId), duplicate: false };
    });
  }
  ingest(fetchResult, options = {}) {
    if (!fetchResult || !Array.isArray(fetchResult.items)) fail('INVALID_EVIDENCE', 'A fetch result with items is required.');
    const sourceId = requiredText(fetchResult.sourceId, 'sourceId', 256);
    const scope = scopeId(fetchResult.scope ?? fetchResult.scopeId);
    this.registry?.assertActive(sourceId, scope);
    const results = [];
    for (const item of fetchResult.items) {
      if (item.deleted) results.push(this.tombstone({ sourceId, scope, uri: item.uri, reason: item.reason ?? 'source item deleted', knownAt: item.knownAt ?? options.knownAt, validTo: item.validTo }));
      else results.push(this.putRevision({ ...item, sourceId, scope, knownAt: item.knownAt ?? fetchResult.fetchedAtMs ?? options.knownAt }));
    }
    return { sourceId, scope, items: results, inserted: results.filter(item => !item.duplicate).length, duplicates: results.filter(item => item.duplicate).length };
  }
  getRevision(revisionId, options = {}) {
    const row = this.db.get('SELECT * FROM evidence_revisions WHERE id=?', revisionId);
    if (!row) return null;
    const source = this.registry?.get?.(row.source_id);
    if (this.registry && (!source || (source.status !== 'active' && options.includeRevoked !== true))) return null;
    const record = parseJson(row.record_json, {});
    const assets = this.db.all('SELECT * FROM evidence_assets WHERE revision_id=? ORDER BY kind,id', revisionId).map(assetRecord);
    const tombstone = this.db.get('SELECT id FROM evidence_tombstones WHERE item_id=? AND (revision_id=? OR (revision_id IS NULL AND known_at>=?)) ORDER BY known_at DESC LIMIT 1', row.item_id, revisionId, row.known_at);
    return {
      ...record, id: row.id, itemId: row.item_id, sourceId: row.source_id, scopeId: row.scope_id, uri: row.uri,
      revision: Number(row.revision), rawHash: row.raw_hash, parsedHash: row.parsed_hash, ocrHash: row.ocr_hash, metadataHash: row.metadata_hash,
      knownAt: nowIso(Number(row.known_at)), knownAtMs: Number(row.known_at), validFromMs: rowTime(row.valid_from), validToMs: rowTime(row.valid_to),
      etag: row.etag, lastModified: row.last_modified, metadata: cleanManifest(record.metadata ?? {}), assets,
      tombstoned: Boolean(tombstone), tombstoneId: tombstone?.id ?? null,
    };
  }
  readRevision(revisionId, options = {}) {
    const revision = this.getRevision(revisionId, options);
    if (!revision) return null;
    const raw = this.readBlob(revision.rawHash);
    const parsed = revision.parsedHash ? this.readBlob(revision.parsedHash) : null;
    const ocr = revision.ocrHash ? this.readBlob(revision.ocrHash) : null;
    return { ...revision, raw: raw?.content ?? null, parsedText: parsed?.content.toString('utf8') ?? null, ocrText: ocr?.content.toString('utf8') ?? null };
  }
  query(filter = {}) {
    const clauses = [];
    const params = [];
    if (filter.sourceId) { clauses.push('r.source_id=?'); params.push(filter.sourceId); }
    if (filter.scope ?? filter.scopeId) { clauses.push('r.scope_id=?'); params.push(scopeId(filter.scope ?? filter.scopeId)); }
    if (filter.uri) { clauses.push('r.uri=?'); params.push(filter.uri); }
    if (filter.knownAt !== undefined) { clauses.push('r.known_at<=?'); params.push(validTime(filter.knownAt, undefined, 'knownAt')); }
    if (filter.validAt !== undefined) {
      const at = validTime(filter.validAt, undefined, 'validAt');
      clauses.push('(r.valid_from IS NULL OR r.valid_from<=?)'); params.push(at);
      clauses.push('(r.valid_to IS NULL OR r.valid_to>?)'); params.push(at);
    }
    if (filter.includeRevoked !== true && this.registry) {
      const activeIds = this.registry.list().filter(source => source.status === 'active').map(source => source.id);
      if (!activeIds.length) clauses.push('0');
      else { clauses.push('r.source_id IN (' + activeIds.map(() => '?').join(',') + ')'); params.push(...activeIds); }
    }
    if (filter.includeTombstoned !== true) {
      clauses.push('NOT EXISTS(SELECT 1 FROM evidence_tombstones t WHERE t.item_id=r.item_id AND (t.revision_id=r.id OR (t.revision_id IS NULL AND t.known_at>=r.known_at))' + (filter.knownAt !== undefined ? ' AND t.known_at<=?' : '') + ')');
      if (filter.knownAt !== undefined) params.push(validTime(filter.knownAt, undefined, 'knownAt'));
    }
    const limit = safeInteger(filter.limit, 100, 'limit', 1, 1000);
    const sql = 'SELECT r.id FROM evidence_revisions r' + (clauses.length ? ' WHERE ' + clauses.join(' AND ') : '') + ' ORDER BY r.known_at DESC,r.revision DESC,r.id DESC LIMIT ' + limit;
    return this.db.all(sql, ...params).map(row => this.getRevision(row.id, { includeRevoked: filter.includeRevoked === true }));
  }
  latest(filter = {}) { return this.query({ ...filter, limit: 1 })[0] ?? null; }
  lineage(revisionId, options = {}) {
    const revision = this.getRevision(revisionId, options);
    if (!revision) return null;
    const relations = this.db.all('SELECT * FROM evidence_lineage WHERE revision_id=? ORDER BY relation,id', revisionId).map(row => ({ id: row.id, revisionId: row.revision_id, parentRevisionId: row.parent_revision_id, sourceId: row.source_id, sourceUri: row.source_uri, relation: row.relation, createdAt: nowIso(Number(row.created_at)) }));
    const ancestors = [];
    const seen = new Set();
    for (const relation of relations) {
      if (!relation.parentRevisionId || seen.has(relation.parentRevisionId)) continue;
      seen.add(relation.parentRevisionId);
      const parent = this.getRevision(relation.parentRevisionId, { includeRevoked: options.includeRevoked === true });
      if (parent) ancestors.push(parent);
    }
    return { revision, relations, ancestors };
  }
  tombstone(input) {
    const sourceId = requiredText(input.sourceId, 'sourceId', 256);
    const scope = scopeId(input.scope ?? input.scopeId);
    const uri = requiredText(input.uri, 'uri', 8192);
    const itemId = 'item:' + sha256(sourceId + '\0' + uri).slice(7);
    const item = this.db.get('SELECT * FROM evidence_items WHERE id=?', itemId);
    if (!item) return { id: null, itemId, sourceId, uri, duplicate: true, missing: true };
    if (item.scope_id !== scope) fail('SCOPE_FORBIDDEN', 'The evidence item scope does not match.');
    const revisionId = input.revisionId ?? null;
    const existing = revisionId
      ? this.db.get('SELECT * FROM evidence_tombstones WHERE item_id=? AND revision_id=? ORDER BY known_at DESC LIMIT 1', itemId, revisionId)
      : this.db.get('SELECT * FROM evidence_tombstones WHERE item_id=? AND revision_id IS NULL ORDER BY known_at DESC LIMIT 1', itemId);
    if (existing) return { ...parseJson(existing.record_json, {}), id: existing.id, duplicate: true };
    const at = this.time(input.knownAt);
    const validFrom = timeOrNull(input.validFrom, 'validFrom');
    const validTo = timeOrNull(input.validTo, 'validTo');
    if (validTo !== null && (validFrom === null || validFrom >= validTo)) fail('INVALID_TIME', 'validTo must be later than validFrom.');
    const tombstoneId = id('tombstone');
    const reason = requiredText(input.reason ?? 'source item deleted', 'reason', 512);
    const record = { schemaVersion: 'tombstone/v1', id: tombstoneId, itemId, revisionId, sourceId, scopeId: scope, uri, knownAt: nowIso(at), validFrom: validFrom === null ? null : nowIso(validFrom), validTo: validTo === null ? null : nowIso(validTo), reason };
    this.db.run('INSERT INTO evidence_tombstones (id,item_id,revision_id,source_id,scope_id,known_at,valid_from,valid_to,reason,record_json) VALUES (?,?,?,?,?,?,?,?,?,?)', tombstoneId, itemId, revisionId, sourceId, scope, at, validFrom, validTo, reason, safeJson(record));
    return { ...record, duplicate: false };
  }
  planSourcePurge(input) {
    const sourceId = requiredText(typeof input === 'string' ? input : input.sourceId, 'sourceId', 256);
    const options = typeof input === 'string' ? {} : input;
    const existing = this.db.get('SELECT id FROM evidence_purge_plans WHERE source_id=? ORDER BY created_at DESC LIMIT 1', sourceId);
    if (existing) return this.getPurgePlan(existing.id);
    const revisions = this.db.all('SELECT id,item_id,scope_id FROM evidence_revisions WHERE source_id=? ORDER BY id', sourceId);
    const scope = scopeId(options.scope ?? revisions[0]?.scope_id ?? 'local:unknown');
    const at = this.time(options.knownAt);
    const reason = requiredText(options.reason ?? 'source authorization revoked', 'reason', 512);
    return this.db.transaction(() => {
      const planId = id('purge');
      this.db.run('INSERT INTO evidence_purge_plans (id,source_id,scope_id,reason,status,created_at) VALUES (?,?,?,?,?,?)', planId, sourceId, scope, reason, 'pending', at);
      const items = new Set();
      for (const row of revisions) {
        const revision = this.getRevision(row.id, { includeRevoked: true });
        const derivedHashes = [...new Set(revision.assets.map(asset => asset.blobHash))];
        this.db.run('INSERT INTO evidence_purge_items (plan_id,revision_id,item_id,scope_id,uri,raw_hash,derived_json,action) VALUES (?,?,?,?,?,?,?,?)', planId, row.id, row.item_id, row.scope_id, revision.uri, revision.rawHash, safeJson(derivedHashes), 'delete-derived');
        items.add(row.item_id);
      }
      for (const itemId of items) {
        const item = this.db.get('SELECT uri,scope_id FROM evidence_items WHERE id=?', itemId);
        this.tombstone({ sourceId, scope: item.scope_id, uri: item.uri, reason, knownAt: at });
      }
      return this.getPurgePlan(planId);
    });
  }
  getPurgePlan(planId) {
    const row = this.db.get('SELECT * FROM evidence_purge_plans WHERE id=?', planId);
    if (!row) return null;
    return {
      id: row.id, sourceId: row.source_id, scopeId: row.scope_id, reason: row.reason, status: row.status,
      createdAt: nowIso(Number(row.created_at)), completedAt: row.completed_at === null ? null : nowIso(Number(row.completed_at)),
      receipt: parseJson(row.receipt_json, null),
      items: this.db.all('SELECT * FROM evidence_purge_items WHERE plan_id=? ORDER BY revision_id', planId).map(item => ({ revisionId: item.revision_id, itemId: item.item_id, scopeId: item.scope_id, uri: item.uri, rawHash: item.raw_hash, derivedHashes: parseJson(item.derived_json, []), action: item.action })),
    };
  }
  getSourcePurgePlan(sourceId) {
    const row = this.db.get('SELECT id FROM evidence_purge_plans WHERE source_id=? ORDER BY created_at DESC LIMIT 1', sourceId);
    return row ? this.getPurgePlan(row.id) : null;
  }
  listPendingPurgePlans() {
    return this.db.all("SELECT id FROM evidence_purge_plans WHERE status='pending' ORDER BY created_at,id").map(row => this.getPurgePlan(row.id));
  }
  completePurgePlan(planId, receipt = {}) {
    const plan = this.getPurgePlan(planId);
    if (!plan) fail('PURGE_PLAN_NOT_FOUND', 'The purge plan does not exist.');
    if (plan.status === 'completed') return plan;
    this.db.run("UPDATE evidence_purge_plans SET status='completed',completed_at=?,receipt_json=? WHERE id=?", this.time(), safeJson(cleanManifest(receipt)), planId);
    return this.getPurgePlan(planId);
  }
  close() { if (this.ownsDatabase) this.db.close(); }
}

export function createEvidenceStore(options) { return new EvidenceStore(options); }
