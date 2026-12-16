import { cleanManifest } from './sources/common.js'
import { CLOUD_GRANT_CAPABILITY, PINNED_PROVIDER_CAPABILITY } from './cloud-grant-capability.ts'
import type { EvidenceStore } from './evidence-store.ts'
import type { LibKnowledgeStore } from '../knowledge-store.js'

interface DbAdapter {
  exec(sql: string): unknown
  get(sql: string, ...params: unknown[]): any
  all(sql: string, ...params: unknown[]): any[]
  run(sql: string, ...params: unknown[]): unknown
}

interface EvidenceRevision {
  id: string
  scopeId: string
  itemId: string
  sourceId: string
  uri: string
  revision: number
  knownAtMs: number
  mimeType?: string
  validFrom?: string | null
  validTo?: string | null
  raw?: Buffer | null
  parsedText?: string | null
  ocrText?: string | null
  tombstoned?: boolean
}

interface ProjectionOptions {
  evidenceStore: EvidenceStore
  knowledgeStore: LibKnowledgeStore
  database?: DbAdapter
  now?: () => number
  afterUpload?: (revision: EvidenceRevision, result: { documentId: string }) => unknown | Promise<unknown>
  onError?: (error: unknown) => void
  tickMs?: number
}

interface ProjectionResult {
  processed: number
  uploaded: number
  deleted: number
  duplicates: number
  skipped: number
}

const DDL = `
CREATE TABLE IF NOT EXISTS knowledge_projection_map (
  revision_id TEXT PRIMARY KEY, document_id TEXT NOT NULL, source_id TEXT NOT NULL, uri TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS knowledge_projection_document ON knowledge_projection_map(document_id);
CREATE TABLE IF NOT EXISTS knowledge_projection_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), last_known_at INTEGER NOT NULL DEFAULT 0,
  last_revision_id TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL
) STRICT;
INSERT OR IGNORE INTO knowledge_projection_state(singleton,last_known_at,last_revision_id,updated_at) VALUES(1,0,'',0);
`

function safeFilename(uri: string): string {
  const name = String(uri ?? '').split(/[\\/]/u).filter(Boolean).at(-1) ?? 'source.txt'
  return name.replace(/[^a-zA-Z0-9._-]+/gu, '_').slice(-160) || 'source.txt'
}

export class KnowledgeProjection {
  private readonly evidence: EvidenceStore
  private readonly knowledge: LibKnowledgeStore
  private readonly db: DbAdapter
  private readonly now: () => number
  private readonly afterUpload?: ProjectionOptions['afterUpload']
  private readonly onError?: ProjectionOptions['onError']
  private closed = false
  private paused = false
  private running: Promise<ProjectionResult | { error: unknown }> | null = null
  private timer: NodeJS.Timeout | null = null
  private readonly tickMs: number
  private readonly purgeBackoff = new Map<string, { failures: number, nextAt: number }>()

  constructor(options: ProjectionOptions) {
    if (!options.evidenceStore || !options.knowledgeStore) throw new Error('evidenceStore and knowledgeStore are required')
    this.evidence = options.evidenceStore
    this.knowledge = options.knowledgeStore
    this.knowledge.ensureDb()
    this.db = options.database ?? this.knowledge.localWriter?.database ?? this.knowledge.db
    if (!this.db) throw new Error('A knowledge SQLite adapter is required')
    this.now = options.now ?? Date.now
    this.afterUpload = options.afterUpload
    this.onError = options.onError
    this.db.exec(DDL)
    this.closed = false
    this.running = null
    this.timer = null
    this.tickMs = options.tickMs ?? 2000
  }

  state() {
    return this.db.get('SELECT last_known_at,last_revision_id,updated_at FROM knowledge_projection_state WHERE singleton=1') ?? { last_known_at: 0, last_revision_id: '', updated_at: 0 }
  }

  async upload(revision: EvidenceRevision): Promise<{ documentId?: string, duplicate?: boolean, skipped?: boolean, reason?: string }> {
    const source = this.evidence.registry?.get(revision.sourceId)
    if (source && source.status !== 'active') return { skipped: true, reason: 'source-revoked' }
    const existing = this.db.get('SELECT document_id,deleted FROM knowledge_projection_map WHERE revision_id=?', revision.id)
    if (existing && existing.deleted !== 1) return { documentId: existing.document_id, duplicate: true }
    const parsed = revision.parsedText ?? revision.ocrText ?? (revision.raw ? revision.raw.toString('utf8') : '')
    if (!parsed.trim()) return { skipped: true, reason: 'no-text-content' }
    const processingPolicy = source?.config?.processingPolicy ?? (source?.type === 'file' ? 'local-only' : undefined)
    let cloudGrant: any, pinnedProvider: any
    if (processingPolicy === 'remote-authorized') {
      const provider: any = await this.knowledge.ensureProvider()
      pinnedProvider = provider?.pin?.() ?? provider
      if (pinnedProvider && pinnedProvider.isLocal !== true) {
        const description = await pinnedProvider.describe?.()
        cloudGrant = await this.evidence.registry.authorizeCloudEmbedding({ sourceId: revision.sourceId, scopeId: revision.scopeId, content: parsed, providerModel: pinnedProvider.getModelName?.(), providerBaseUrl: description?.baseUrl ?? pinnedProvider.baseUrl })
      }
    }
    const result = await this.knowledge.uploadDocument({
      scopeId: revision.scopeId,
      userId: revision.scopeId,
      filename: safeFilename(revision.uri),
      mimeType: revision.mimeType ?? 'text/plain',
      content: parsed,
      ...(processingPolicy ? { processingPolicy } : {}),
      metadata: cleanManifest({
        sourceRevisionId: revision.id,
        sourceItemId: revision.itemId,
        sourceId: revision.sourceId,
        sourceRecordId: revision.sourceId,
        sourceUri: revision.uri,
        logicalDocumentId: revision.itemId,
        revision: revision.revision,
        knownAt: revision.knownAtMs,
        validFrom: revision.validFrom,
        validTo: revision.validTo,
      }),
      [CLOUD_GRANT_CAPABILITY]: cloudGrant,
      [PINNED_PROVIDER_CAPABILITY]: pinnedProvider,
    })
    if (this.afterUpload) await this.afterUpload(revision, result)
    this.db.run('INSERT INTO knowledge_projection_map(revision_id,document_id,source_id,uri,deleted,updated_at) VALUES(?,?,?,?,0,?) ON CONFLICT(revision_id) DO UPDATE SET document_id=excluded.document_id,deleted=0,updated_at=excluded.updated_at', revision.id, result.documentId, revision.sourceId, revision.uri, this.now())
    return { documentId: result.documentId, duplicate: false }
  }

  revokeSource(sourceId: string): number {
    const database: any = this.knowledge.db
    if (!database) return 0
    const rows = database.prepare('SELECT id,metadata FROM documents').all()
    const revisionIds = new Set(this.evidence.db.all('SELECT id FROM evidence_revisions WHERE source_id=?', sourceId).map((row: any) => row.id))
    let updated = 0
    for (const row of rows) {
      let metadata: any
      try { metadata = JSON.parse(row.metadata ?? '{}') } catch { continue }
      if (metadata.sourceRecordId !== sourceId && metadata.document?.sourceRecordId !== sourceId && !revisionIds.has(metadata.sourceRevisionId) && !revisionIds.has(metadata.document?.sourceRevisionId)) continue
      const next = { ...metadata, authorizationStatus: 'revoked', revoked: true, revokedAt: new Date(this.now()).toISOString() }
      database.prepare('UPDATE documents SET metadata=? WHERE id=?').run(JSON.stringify(next), row.id)
      updated++
    }
    return updated
  }

  async remove(revision: EvidenceRevision): Promise<{ deleted?: boolean, duplicate?: boolean, missing?: boolean, documentId?: string, error?: string }> {
    const existing = this.db.get('SELECT document_id FROM knowledge_projection_map WHERE revision_id=?', revision.id)
    if (!existing) {
      const database: any = this.knowledge.db
      if (!database) return { deleted: false, error: 'KNOWLEDGE_UNAVAILABLE' }
      const candidates = database.prepare('SELECT id,metadata FROM documents WHERE scopeId=? AND userId=?').all(revision.scopeId, revision.scopeId)
      let documentId: string | undefined
      for (const candidate of candidates) {
        let metadata: any
        try { metadata = JSON.parse(candidate.metadata ?? '{}') } catch { continue }
        if (metadata.sourceRecordId !== revision.sourceId && metadata.document?.sourceRecordId !== revision.sourceId && metadata.sourceRevisionId !== revision.id && metadata.document?.sourceRevisionId !== revision.id) continue
        documentId = candidate.id
        const deleted = await this.knowledge.deleteDocument({ scopeId: revision.scopeId, userId: revision.scopeId, id: candidate.id })
        if (!deleted.deleted) return { deleted: false, documentId: candidate.id }
      }
      return documentId ? { deleted: true, documentId } : { deleted: false, missing: true }
    }
    if (existing.deleted === 1) return { deleted: true, duplicate: true }
    const result = await this.knowledge.deleteDocument({ scopeId: revision.scopeId, userId: revision.scopeId, id: existing.document_id })
    this.db.run('UPDATE knowledge_projection_map SET deleted=1,updated_at=? WHERE revision_id=?', this.now(), revision.id)
    return { deleted: result.deleted === true, documentId: existing.document_id }
  }

  advance(revision: Pick<EvidenceRevision, 'id' | 'knownAtMs'>) {
    this.db.run('UPDATE knowledge_projection_state SET last_known_at=?,last_revision_id=?,updated_at=? WHERE singleton=1', revision.knownAtMs, revision.id, this.now())
  }

  async processTombstones(result: ProjectionResult) {
    const rows = this.evidence.db.all('SELECT item_id,revision_id FROM evidence_tombstones ORDER BY known_at,id')
    for (const row of rows) {
      if (row.revision_id) {
        const revision = this.evidence.getRevision(row.revision_id, { includeRevoked: true })
        if (!revision) continue
        const removed = await this.remove(revision)
        if (removed.deleted) result.deleted++
        else if (removed.duplicate) result.duplicates++
        continue
      }
      const revisions = this.evidence.db.all('SELECT id FROM evidence_revisions WHERE item_id=?', row.item_id)
      for (const entry of revisions) {
        const revision = this.evidence.getRevision(entry.id, { includeRevoked: true })
        if (!revision) continue
        const removed = await this.remove(revision)
        if (removed.deleted) result.deleted++
        else if (removed.duplicate) result.duplicates++
      }
    }
  }

  async recoverPurges(): Promise<void> {
    this.evidence.registry?.recoverPurges?.()
    const now = this.now()
    const pendingPlans: Array<{ id: string }> = this.evidence.listPendingPurgePlans()
    const pendingIds = new Set(pendingPlans.map(plan => plan.id))
    for (const id of this.purgeBackoff.keys()) if (!pendingIds.has(id)) this.purgeBackoff.delete(id)
    for (const plan of pendingPlans) {
      const entry = this.purgeBackoff.get(plan.id)
      if (entry && now < entry.nextAt) continue
      try {
        const result = await this.completePurgePlan(plan.id, { recovery: 'projection' }) as { pending?: string[] }
        if (Array.isArray(result?.pending) && result.pending.length) throw Object.assign(new Error('Purge plan still has pending items'), { code: 'PURGE_PENDING' })
        this.purgeBackoff.delete(plan.id)
      } catch (error) {
        const failures = (entry?.failures ?? 0) + 1
        this.purgeBackoff.set(plan.id, { failures, nextAt: now + Math.min(300_000, this.tickMs * 2 ** failures) })
        this.onError?.(error)
      }
    }
  }

  async runOnce(options: { limit?: number } = {}): Promise<ProjectionResult> {
    const state = this.state()
    const rows = this.evidence.db.all('SELECT id FROM evidence_revisions WHERE known_at>? OR (known_at=? AND id>?) ORDER BY known_at,id LIMIT ?', state.last_known_at, state.last_known_at, state.last_revision_id, Math.max(1, Math.min(500, options.limit ?? 100)))
    const result = { processed: 0, uploaded: 0, deleted: 0, duplicates: 0, skipped: 0 }
    await this.recoverPurges()
    await this.processTombstones(result)
    for (const row of rows) {
      const revision = this.evidence.readRevision(row.id, { includeRevoked: true })
      if (!revision) { this.advance({ id: row.id, knownAtMs: state.last_known_at }); continue }
      if (revision.tombstoned) {
        const removed = await this.remove(revision)
        if (removed.deleted) result.deleted++
        else if (removed.duplicate) result.duplicates++
      } else {
        const uploaded = await this.upload(revision)
        if (uploaded.skipped) result.skipped++
        else if (uploaded.duplicate) result.duplicates++
        else result.uploaded++
      }
      this.advance(revision)
      result.processed++
    }
    return result
  }

  async completePurgePlan(planId: string, receipt: Record<string, unknown> = {}) {
    const plan = this.evidence.getPurgePlan(planId)
    if (!plan) throw new Error('PURGE_PLAN_NOT_FOUND')
    let deleted = 0
    const pending: string[] = []
    for (const item of plan.items) {
      const revision = this.evidence.getRevision(item.revisionId, { includeRevoked: true })
      if (!revision) {
        if (this.db.get('SELECT document_id FROM knowledge_projection_map WHERE revision_id=?', item.revisionId)) pending.push(item.revisionId)
        continue
      }
      const result = await this.remove(revision)
      if (result.deleted || result.duplicate || result.missing) { if (result.deleted) deleted++; continue }
      pending.push(item.revisionId)
    }
    if (pending.length) return { ...this.evidence.getPurgePlan(planId), deleted, pending }
    return this.evidence.completePurgePlan(planId, { ...receipt, deleted })
  }

  start() {
    if (this.closed || this.paused || this.timer) return
    const tick = async () => {
      if (this.closed || this.paused) return
      this.running = this.runOnce().catch(error => { this.onError?.(error); return { error } })
      await this.running
      this.running = null
      if (!this.closed && !this.paused) {
        this.timer = setTimeout(tick, this.tickMs)
        this.timer.unref?.()
      }
    }
    this.timer = setTimeout(tick, 0)
    this.timer.unref?.()
  }

  async pause() {
    this.paused = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.running) await this.running
  }

  async resume() {
    if (this.closed) return
    this.paused = false
    this.start()
  }

  async close() {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.running) await this.running
  }
}

export function createKnowledgeProjection(options: ProjectionOptions) { return new KnowledgeProjection(options) }
