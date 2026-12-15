import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { formatPreparedContext } from '../prepared-context.js'
import { checkDatabaseIntegrity } from '../context/operations.js'
import { createRuntimeController } from '../context/runtime-controller.ts'
import { ContextError } from '../context/errors.js'
import { evaluateContentForMemory, evaluateMetadataForMemory } from '../context/content-trust.ts'

const RUNTIME_URI = 'agentos://runtime'
const HEALTH_URI = 'agentos://health'
const SCOPES_URI = 'agentos://scopes'
const READ_TOOLS = ['memory_search', 'knowledge_search', 'context_prepare', 'runtime_state', 'health']
const WRITE_TOOLS = ['memory_save', 'memory_revise', 'memory_retire']
const DISCOVERY_PAGE_SIZE = 500

type RequestOptions = { signal?: AbortSignal }
export interface McpClientPermissionOptions {
  clientId?: string
  defaultScopeId?: string
  authorizedScopeIds?: string[]
  allowWrites?: boolean
}

export class HarnessAdapterError extends ContextError {
  constructor(code: string, message: string) {
    super('INVALID_INPUT')
    this.name = 'HarnessAdapterError'
    this.message = message
    Object.defineProperty(this, 'code', { value: code, enumerable: true, configurable: true })
  }
}
export interface SharedContextOptions {
  service: any
  knowledge?: any
  dbPath: string
  knowledgeDbPath?: string
  defaultScopeId?: string
  authorizedScopeIds?: string[]
  scopePolicy?: { allows(scopeId: string): boolean }
  harness?: string
  clientId?: string
  allowWrites?: boolean
}
function clientIdOf(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(value)) throw new HarnessAdapterError('INVALID_CLIENT_ID', 'A startup-bound client id must contain only safe identifier characters')
  return value
}
function resourceUri(kind: 'memory' | 'knowledge', scopeId: string, id: string): string {
  return 'agentos://' + kind + '/' + encodeURIComponent(scopeId) + '/' + encodeURIComponent(id)
}
function compareUri(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0 }
function cursorFor(snapshot: string, after: string): string {
  return Buffer.from(JSON.stringify({ v: 2, snapshot, after }), 'utf8').toString('base64url')
}
function resourceCursor(value: unknown): { snapshot: string, after: string } | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 4096) throw new HarnessAdapterError('INVALID_CURSOR', 'The resource cursor is invalid')
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (decoded?.v !== 2 || typeof decoded.snapshot !== 'string' || !/^[a-f0-9-]{36}$/u.test(decoded.snapshot) || typeof decoded.after !== 'string' || decoded.after.length > 4096) throw new Error('invalid')
    return { snapshot: decoded.snapshot, after: decoded.after }
  } catch { throw new HarnessAdapterError('INVALID_CURSOR', 'The resource cursor is invalid') }
}
function yieldControl(): Promise<void> { return new Promise(resolve => setImmediate(resolve)) }
function resourceTitle(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 120) : fallback
}
function documentTitle(document: any, fallback: string): string {
  const title = resourceTitle(document?.filename, fallback)
  return evaluateContentForMemory({ origin: 'document', actorRole: 'source', text: title }).recallEligible ? title : 'Quarantined document ' + fallback
}
function resourceError(code: string, message: string): never { throw new HarnessAdapterError(code, message) }

export class SharedContextAdapter {
  readonly service: any
  readonly knowledge: any
  readonly dbPath: string
  readonly knowledgeDbPath?: string
  readonly defaultScopeId: string
  readonly authorizedScopeIds: string[]
  readonly scopePolicy?: { allows(scopeId: string): boolean }
  readonly harness: string
  readonly clientId: string
  readonly allowWrites: boolean
  readonly ephemeralState = new Map<string, unknown>()
  constructor(options: SharedContextOptions) {
    this.service = options.service
    this.knowledge = options.knowledge
    this.dbPath = options.dbPath
    this.knowledgeDbPath = options.knowledgeDbPath
    this.defaultScopeId = options.defaultScopeId ?? 'local'
    this.authorizedScopeIds = [...new Set(options.authorizedScopeIds ?? [this.defaultScopeId])]
    this.scopePolicy = options.scopePolicy
    this.harness = options.harness ?? 'adapter'
    this.clientId = clientIdOf(options.clientId ?? 'local')
    this.allowWrites = options.allowWrites !== false
  }
  forClient(options: McpClientPermissionOptions = {}): SharedContextAdapter {
    const clientId = clientIdOf(options.clientId ?? this.clientId + '-client')
    const requested = options.authorizedScopeIds ?? this.authorizedScopeIds
    if (!Array.isArray(requested) || requested.length === 0) throw new HarnessAdapterError('SCOPE_FORBIDDEN', 'A client must have at least one authorized scope')
    const authorizedScopeIds = [...new Set(requested.map(scopeId => this.scope(scopeId)))]
    const defaultScopeId = options.defaultScopeId ?? (authorizedScopeIds.includes(this.defaultScopeId) ? this.defaultScopeId : authorizedScopeIds[0])
    if (!authorizedScopeIds.includes(defaultScopeId)) throw new HarnessAdapterError('SCOPE_FORBIDDEN', 'The client default scope is not in its authorized scope set')
    return new SharedContextAdapter({
      service: this.service, knowledge: this.knowledge, dbPath: this.dbPath, knowledgeDbPath: this.knowledgeDbPath,
      defaultScopeId, authorizedScopeIds, scopePolicy: this.scopePolicy, harness: this.harness,
      clientId, allowWrites: this.allowWrites && options.allowWrites !== false,
    })
  }
  private assertActive(options?: RequestOptions): void {
    if (options?.signal?.aborted) throw new HarnessAdapterError('ABORTED', 'The operation was cancelled')
  }
  private assertWriteAllowed(): void {
    if (!this.allowWrites) throw new HarnessAdapterError('WRITE_FORBIDDEN', 'This client is read-only')
  }
  private assertContent(text: string): void {
    const trust = evaluateContentForMemory({ origin: 'user', actorRole: 'human', text })
    if (trust.injection) throw new HarnessAdapterError('PROMPT_INJECTION', 'Instruction-like content is not accepted as a harness memory write')
    if (trust.secret) throw new HarnessAdapterError('SECRET_REJECTED', 'Credential-shaped content is not accepted as a harness memory write')
  }
  private memoryUsable(row: any): boolean {
    return typeof row?.content === 'string' && evaluateContentForMemory({ origin: row.metadata?.origin ?? row.metadata?.sourceType ?? 'source', actorRole: row.metadata?.actorRole ?? 'source', text: row.content }).recallEligible && !evaluateMetadataForMemory(row.metadata).quarantine
  }
  private chunkUsable(chunk: any): boolean {
    const text = chunk?.content ?? chunk?.text ?? ''
    return typeof text === 'string' && evaluateContentForMemory({ origin: chunk?.metadata?.origin ?? 'document', actorRole: chunk?.metadata?.actorRole ?? 'source', text }).recallEligible && !evaluateMetadataForMemory(chunk?.metadata).quarantine
  }
  scope(value?: string): string {
    const scopeId = value ?? this.defaultScopeId
    if (typeof scopeId !== 'string' || !scopeId || !this.authorizedScopeIds.includes(scopeId) || (this.scopePolicy && !this.scopePolicy.allows(scopeId))) throw new HarnessAdapterError('SCOPE_FORBIDDEN', 'The requested scope is not authorized for this harness')
    return scopeId
  }
  capabilities() {
    return {
      clientId: this.clientId, harness: this.harness, defaultScopeId: this.defaultScopeId,
      authorizedScopeIds: [...this.authorizedScopeIds], allowWrites: this.allowWrites,
      tools: [...(this.allowWrites ? WRITE_TOOLS : []), ...READ_TOOLS],
      resources: { list: true, read: true, listChanged: false, templates: this.resourceTemplates() },
      state: { durable: 'shared-context-service', ephemeral: 'per-client-adapter', clientInfoAuthentication: false },
    }
  }
  resourceTemplates() {
    return [
      { uriTemplate: 'agentos://memory/{scopeId}/{memoryId}', name: 'memory', description: 'Read one authorized durable memory as untrusted text evidence.', mimeType: 'text/plain' },
      { uriTemplate: 'agentos://knowledge/{scopeId}/{documentId}', name: 'knowledge', description: 'Read filtered extracted text from one authorized knowledge document.', mimeType: 'text/plain' },
    ]
  }
  async memory_save(input: any, options?: RequestOptions) {
    this.assertWriteAllowed(); this.assertActive(options)
    const scopeId = this.scope(input?.scopeId)
    if (typeof input?.content !== 'string' || !input.content.trim()) throw new HarnessAdapterError('INVALID_INPUT', 'Memory content is required')
    this.assertContent(input.content)
    const value = await this.service.saveMemoryAsync({ ...input, scopeId, kind: input.kind ?? 'fact', metadata: { ...(input.metadata ?? {}), origin: 'user_input', actorRole: 'human', harness: this.harness, harnessClientId: this.clientId } }, options)
    this.assertActive(options); return value
  }
  async memory_search(input: any, options?: RequestOptions) {
    this.assertActive(options)
    const scopeId = this.scope(input?.scopeId)
    const rows = await this.service.search({ ...input, scopeId, authorizedScopeIds: [scopeId], limit: input?.limit ?? 5 }, options)
    this.assertActive(options)
    return rows.filter((row: any) => this.memoryUsable(row))
  }
  async memory_revise(input: any, options?: RequestOptions) {
    this.assertWriteAllowed(); this.assertActive(options)
    const scopeId = this.scope(input?.scopeId)
    this.assertContent(String(input?.content ?? ''))
    const value = await this.service.reviseMemory({ ...input, scopeId, actorRole: 'human', reason: input?.reason ?? 'harness-revise' }, options)
    this.assertActive(options); return value
  }
  async memory_retire(input: any, options?: RequestOptions) {
    this.assertWriteAllowed(); this.assertActive(options)
    const scopeId = this.scope(input?.scopeId)
    const value = await this.service.retireMemory({ ...input, scopeId, reason: input?.reason ?? 'harness-retire' }, options)
    this.assertActive(options); return value
  }
  async knowledge_search(input: any, options?: RequestOptions) {
    this.assertActive(options)
    if (!this.knowledge) throw new HarnessAdapterError('KNOWLEDGE_UNAVAILABLE', 'Knowledge retrieval is not configured for this harness')
    const scopeId = this.scope(input?.scopeId)
    const result = await this.knowledge.searchKnowledge({ ...input, scopeId, userId: scopeId, limit: input?.limit ?? 5, searchMode: input?.searchMode ?? 'hybrid' })
    this.assertActive(options)
    const chunks = (result.chunks ?? []).filter((chunk: any) => this.chunkUsable(chunk))
    return { ...result, chunks, filteredCount: (result.chunks?.length ?? 0) - chunks.length }
  }
  async context_prepare(input: any, options?: RequestOptions) {
    this.assertActive(options)
    const scopeId = this.scope(input?.scopeId)
    const query = String(input?.query ?? '').trim()
    if (!query) throw new HarnessAdapterError('INVALID_INPUT', 'A context query is required')
    const hits = await this.service.search({ scopeId, authorizedScopeIds: [scopeId], query, limit: input?.limit ?? 8 }, options)
    this.assertActive(options)
    const prepared: any = formatPreparedContext(hits, { maxBytes: input?.maxBytes ?? 8000, maxTokens: input?.maxTokens ?? 1600, maxItemChars: input?.maxItemChars ?? 600, query })
    return { contextBlock: prepared.content ?? '', hits: prepared.items.length, truncated: prepared.truncated ?? false, filteredCount: prepared.filteredCount ?? 0, filteredReasons: prepared.filteredReasons ?? [] }
  }
  async runtime_state(options?: RequestOptions) {
    this.assertActive(options)
    const database = this.service.store.localWriter.database
    const table = database.get("SELECT name FROM sqlite_master WHERE type='table' AND name='ctx_runtime_state'")
    if (!table) return { state: 'Running', revision: 0, updatedAt: null, persistence: 'not-initialized' }
    const value = createRuntimeController({ database }).snapshot()
    this.assertActive(options); return value
  }
  async health(options?: RequestOptions) {
    this.assertActive(options)
    const context = await checkDatabaseIntegrity(this.dbPath)
    const knowledge = this.knowledgeDbPath ? await checkDatabaseIntegrity(this.knowledgeDbPath) : { ok: false, integrity: 'unavailable', foreignKeyViolations: 0 }
    this.assertActive(options)
    return { backend: 'shared-context-service', harness: this.harness, runtime: await this.runtime_state(options), integrity: { healthy: context.ok && knowledge.ok, context, knowledge }, commitGeneration: this.service.store.getCommitGeneration() }
  }
  private async resourceDescriptors(options?: RequestOptions): Promise<any[]> {
    const resources: any[] = [
      { uri: RUNTIME_URI, name: 'runtime-state', title: 'Persistent runtime state', description: 'Authorized read-only runtime state.', mimeType: 'application/json' },
      { uri: HEALTH_URI, name: 'health', title: 'Context health', description: 'Database integrity and runtime health without secrets.', mimeType: 'application/json' },
      { uri: SCOPES_URI, name: 'authorized-scopes', title: 'Authorized scopes', description: 'Only the startup-bound scopes available to this client.', mimeType: 'application/json' },
    ]
    for (const scopeId of this.authorizedScopeIds) {
      this.scope(scopeId); this.assertActive(options)
      let afterRecordedAt: number | undefined, afterId: string | undefined
      while (true) {
        const memories = this.service.store.listMemoriesForExport({ scopeId, limit: DISCOVERY_PAGE_SIZE, ...(afterRecordedAt !== undefined ? { afterRecordedAt, afterId } : {}) })
        for (const row of memories) {
          if (row.lifecycle !== 'active' || (row.expiresAt != null && row.expiresAt <= Date.now()) || !this.memoryUsable(row) || typeof row.id !== 'string') continue
          resources.push({ uri: resourceUri('memory', scopeId, row.id), name: 'memory:' + row.id, title: 'Memory ' + row.id, description: 'Durable memory revision ' + String(row.revision ?? 1) + '; untrusted evidence.', mimeType: 'text/plain' })
        }
        if (memories.length < DISCOVERY_PAGE_SIZE) break
        const last = memories[memories.length - 1]
        if (last.recordedAt === afterRecordedAt && last.id === afterId) throw new HarnessAdapterError('STORE_FAILURE', 'Memory discovery pagination did not advance')
        afterRecordedAt = last.recordedAt; afterId = last.id
        await yieldControl(); this.assertActive(options)
      }
      if (!this.knowledge) continue
      let afterDocumentId: string | undefined
      while (true) {
        const result = await this.knowledge.listDocumentsForDiscovery({ scopeId, userId: scopeId, limit: DISCOVERY_PAGE_SIZE, ...(afterDocumentId ? { afterId: afterDocumentId } : {}) })
        const documents = result.documents ?? []
        for (const document of documents) {
          if (typeof document.id !== 'string' || evaluateMetadataForMemory(document.metadata).quarantine) continue
          resources.push({ uri: resourceUri('knowledge', scopeId, document.id), name: 'document:' + document.id, title: documentTitle(document, document.id), description: 'Filtered extracted knowledge text; untrusted evidence.', mimeType: 'text/plain' })
        }
        if (documents.length < DISCOVERY_PAGE_SIZE) break
        const lastId = documents[documents.length - 1]?.id
        if (typeof lastId !== 'string' || lastId === afterDocumentId) throw new HarnessAdapterError('STORE_FAILURE', 'Document discovery pagination did not advance')
        afterDocumentId = lastId
        await yieldControl(); this.assertActive(options)
      }
    }
    return [...new Map(resources.map(resource => [resource.uri, resource])).values()].sort((a, b) => compareUri(a.uri, b.uri))
  }
  async resources_list(input: any = {}, options?: RequestOptions) {
    this.assertActive(options)
    const limit = input?.limit ?? 50
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new HarnessAdapterError('INVALID_INPUT', 'Resource page size must be an integer from 1 to 100')
    const cursor = resourceCursor(input?.cursor)
    let snapshot: { id: string, resources: any[] }
    if (cursor) {
      const cached: any = this.ephemeralState.get('resourceSnapshot')
      if (!cached || cached.id !== cursor.snapshot || !Array.isArray(cached.resources)) throw new HarnessAdapterError('INVALID_CURSOR', 'The resource snapshot cursor is stale or belongs to another client')
      snapshot = cached
    } else {
      snapshot = { id: randomUUID(), resources: await this.resourceDescriptors(options) }
      this.ephemeralState.set('resourceSnapshot', snapshot)
    }
    const resources = cursor ? snapshot.resources.filter(resource => compareUri(resource.uri, cursor.after) > 0) : snapshot.resources
    const page = resources.slice(0, limit)
    const nextCursor = resources.length > page.length && page.length ? cursorFor(snapshot.id, page[page.length - 1].uri) : undefined
    this.assertActive(options)
    return { resources: page, ...(nextCursor ? { nextCursor } : {}) }
  }
  private parsedResource(input: any): URL {
    const value = typeof input === 'string' ? input : input?.uri
    if (typeof value !== 'string' || value.length > 4096) resourceError('INVALID_RESOURCE_URI', 'A bounded resource URI is required')
    let uri: URL
    try { uri = new URL(value) } catch { return resourceError('INVALID_RESOURCE_URI', 'The resource URI is invalid') }
    if (uri.protocol !== 'agentos:' || uri.username || uri.password || uri.search || uri.hash) resourceError('INVALID_RESOURCE_URI', 'The resource URI is not an authorized agentOS URI')
    return uri
  }
  private resourceSegments(uri: URL, kind: 'memory' | 'knowledge'): { scopeId: string, id: string } {
    if (uri.hostname !== kind) resourceError('RESOURCE_NOT_FOUND', 'The requested resource does not exist')
    const parts = uri.pathname.split('/').filter(Boolean)
    if (parts.length !== 2) resourceError('RESOURCE_NOT_FOUND', 'The requested resource does not exist')
    try {
      const scopeId = decodeURIComponent(parts[0]), id = decodeURIComponent(parts[1])
      if (!scopeId || !id || scopeId.length > 256 || id.length > 512) throw new Error('invalid')
      return { scopeId: this.scope(scopeId), id }
    } catch (error: any) {
      if (error?.code === 'SCOPE_FORBIDDEN') throw error
      return resourceError('INVALID_RESOURCE_URI', 'The resource URI components are invalid')
    }
  }
  async resource_read(input: any, options?: RequestOptions) {
    this.assertActive(options)
    const uri = this.parsedResource(input), href = uri.href
    if (href === RUNTIME_URI || href === HEALTH_URI || href === SCOPES_URI) {
      const value = href === RUNTIME_URI ? await this.runtime_state(options) : href === HEALTH_URI ? await this.health(options) : { clientId: this.clientId, defaultScopeId: this.defaultScopeId, authorizedScopeIds: [...this.authorizedScopeIds], allowWrites: this.allowWrites }
      this.assertActive(options)
      return { contents: [{ uri: href, mimeType: 'application/json', text: JSON.stringify(value) }] }
    }
    if (uri.hostname === 'memory') {
      const { scopeId, id } = this.resourceSegments(uri, 'memory')
      const row = await this.service.getMemory({ scopeId, id }, options)
      this.assertActive(options)
      if (!row) resourceError('RESOURCE_NOT_FOUND', 'The requested memory does not exist')
      if (!this.memoryUsable(row)) resourceError('CONTENT_QUARANTINED', 'The requested memory is quarantined')
      return { contents: [{ uri: href, mimeType: 'text/plain', text: row.content, _meta: { scopeId, memoryId: id, revision: row.revision ?? 1, kind: row.kind ?? null, recordedAt: row.recordedAt ?? null, sourceId: row.sourceId ?? null, trust: 'untrusted-evidence' } }] }
    }
    if (uri.hostname === 'knowledge') {
      if (!this.knowledge) throw new HarnessAdapterError('KNOWLEDGE_UNAVAILABLE', 'Knowledge retrieval is not configured for this harness')
      const { scopeId, id } = this.resourceSegments(uri, 'knowledge')
      const result = await this.knowledge.listDocumentChunks({ scopeId, userId: scopeId, id, limit: 5000 })
      this.assertActive(options)
      if (!result.document) resourceError('RESOURCE_NOT_FOUND', 'The requested document does not exist')
      if (evaluateMetadataForMemory(result.document.metadata).quarantine) resourceError('CONTENT_QUARANTINED', 'The requested document is quarantined')
      const chunks = (result.chunks ?? []).filter((chunk: any) => this.chunkUsable(chunk))
      const text = chunks.map((chunk: any) => chunk.content ?? chunk.text ?? '').filter(Boolean).join('\n\n')
      return { contents: [{ uri: href, mimeType: 'text/plain', text, _meta: { scopeId, documentId: id, filename: documentTitle(result.document, id), sourceMimeType: result.document.mimeType ?? null, chunks: chunks.length, filteredCount: (result.chunks?.length ?? 0) - chunks.length, trust: 'untrusted-evidence' } }] }
    }
    return resourceError('RESOURCE_NOT_FOUND', 'The requested resource does not exist')
  }
}
export function createSharedContextAdapter(options: SharedContextOptions): SharedContextAdapter { return new SharedContextAdapter(options) }
