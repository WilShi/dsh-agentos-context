import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { createRpcEffectManifest, type RouteGrant, type RouteGrantAuthority, type VerifiedPrincipal } from './authorization.ts'
import type { ModelRouter, RouteResult } from './model-router.ts'
import {
  inspectImage,
  type ImageBytes,
  type ImageInspection,
  type OcrBlockInput,
  type OcrProvider,
  type OcrProviderIdentity,
  type OcrProviderRequest,
  type OcrProviderResult,
  type SupportedImageMimeType,
} from './ocr-worker.ts'

export interface OcrProviderSelection extends OcrProviderIdentity {
  principal?: VerifiedPrincipal
  policyId?: string
  notAfter?: number
}

export interface EvidenceAsset {
  id: string
  revisionId: string
  kind: string
  blobHash: string
  name: string | null
  metadata: Record<string, unknown>
}

export interface ImageEvidenceMetadata {
  schemaVersion: 'image-pipeline/v1'
  recipeHash: string
  image: ImageInspection
  ocr: {
    status: 'completed' | 'unavailable'
    sourceImageHash: string
    generationHash?: string
    provider: OcrProviderIdentity
    textBytes?: number
    blocks?: OcrBlockInput[]
    error?: { code: string, attempts: number }
  }
  lineage: {
    relation: 'ocr-derived-from-image'
    sourceId: string
    scopeId: string
    uri: string
    imageHash: string
  }
}

export interface EvidenceRevision {
  id: string
  itemId: string
  sourceId: string
  scopeId: string
  uri: string
  revision: number
  rawHash: string
  parsedHash: string | null
  ocrHash: string | null
  metadataHash: string
  metadata: ImageEvidenceMetadata
  assets: EvidenceAsset[]
  tombstoned: boolean
  [key: string]: unknown
}

export interface EvidencePurgePlan {
  id: string
  sourceId: string
  scopeId: string
  status: string
  items: Array<{ revisionId: string, rawHash: string, derivedHashes: string[] }>
  [key: string]: unknown
}

export interface EvidenceStoreLike {
  registry?: { assertActive(sourceId: string, scope: string): void } | null
  putRevision(input: Record<string, unknown>): EvidenceRevision
  readRevision(revisionId: string): (EvidenceRevision & { raw: Buffer | null, ocrText: string | null }) | null
  getRevision(revisionId: string): EvidenceRevision | null
  query(filter?: Record<string, unknown>): EvidenceRevision[]
  lineage(revisionId: string): unknown
  tombstone(input: Record<string, unknown>): unknown
  planSourcePurge(input: string | Record<string, unknown>): EvidencePurgePlan
  getPurgePlan(planId: string): EvidencePurgePlan | null
  readBlob(hash: string): { content: Buffer } | null
}

export interface ModelRouterLike {
  readonly authority?: Pick<RouteGrantAuthority, 'consume'>
  readonly registry: { get(providerId: string): { destination: RouteResult['destination'] } }
  route(input: Parameters<ModelRouter['route']>[0]): Promise<RouteResult>
}

export interface ImagePipelineOptions {
  evidenceStore: EvidenceStoreLike
  providers?: Record<string, OcrProvider>
  defaultProvider?: OcrProviderSelection
  modelRouter?: ModelRouterLike
  maxBytes?: number
  maxPixels?: number
  maxTotalPixels?: number
  maxPages?: number
  maxOcrBytes?: number
  maxBlocks?: number
  timeoutMs?: number
  retries?: number
  retryDelayMs?: number
  degradeOnOcrFailure?: boolean
  now?: () => number
  nonce?: () => string
}

export interface ImageIngestInput {
  bytes: ImageBytes
  mimeType?: string
  sourceId: string
  scope?: string
  scopeId?: string
  uri: string
  name?: string
  knownAt?: number
  validFrom?: number
  validTo?: number
  provider?: OcrProviderSelection
  force?: boolean
  signal?: AbortSignal
}

export interface OcrEvidence {
  text: string
  blocks: OcrBlockInput[]
  pageCount: number
  generationHash: string
  recipeHash: string
  assetHash: string
  metadataHash: string
  provider: OcrProviderIdentity
}

export interface ImagePipelineResult {
  status: 'completed' | 'degraded'
  duplicate: boolean
  replay: boolean
  revision: EvidenceRevision
  lineage: unknown
  image: {
    hash: string
    inspection: ImageInspection
    asset: EvidenceAsset
  }
  ocr: OcrEvidence | null
  error: { code: string, attempts: number } | null
}

interface NormalizedOcr {
  text: string
  blocks: OcrBlockInput[]
}

interface RoutedProvider {
  identity: OcrProviderIdentity
  grant?: RouteGrant
}

export class ImagePipelineError extends Error {
  readonly code: string
  readonly retryable: boolean

  constructor(code: string, message: string, options: { retryable?: boolean, cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ImagePipelineError'
    this.code = code
    this.retryable = options.retryable === true
  }
}

function fail(code: string, message: string, options: { retryable?: boolean, cause?: unknown } = {}): never {
  throw new ImagePipelineError(code, message, options)
}

function text(value: unknown, field: string, maximum = 512): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\u0000-\u001f]/u.test(value)) fail('INVALID_IMAGE_INPUT', field + ' is invalid.')
  return value.trim().normalize('NFC')
}

function integer(value: number | undefined, fallback: number, field: string, minimum: number, maximum: number): number {
  const result = value ?? fallback
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) fail('INVALID_IMAGE_LIMIT', field + ' is invalid.')
  return result
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])]))
  }
  return value
}

function hashCanonical(value: unknown): string {
  return 'sha256:' + createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

function copyBytes(value: ImageBytes): Buffer {
  if (value instanceof ArrayBuffer) return Buffer.from(value.slice(0))
  if (value instanceof Uint8Array) return Buffer.from(value)
  fail('INVALID_IMAGE_BYTES', 'Image content must be a Uint8Array or ArrayBuffer.')
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown })?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/u.test(code) ? code : 'OCR_PROVIDER_FAILED'
}

function routingError(error: unknown): boolean {
  const code = errorCode(error)
  return code.startsWith('ROUTE_') || code.startsWith('MODEL_') || code.startsWith('PRINCIPAL_') || code === 'UNKNOWN_EFFECT'
}

function retryable(error: unknown, code: string): boolean {
  return (error as { retryable?: unknown })?.retryable === true || ['OCR_TIMEOUT', 'OCR_PROVIDER_UNAVAILABLE', 'OCR_RATE_LIMITED'].includes(code)
}

function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (milliseconds === 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ImagePipelineError('CANCELLED', 'The image operation was cancelled.'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', aborted)
      resolve()
    }, milliseconds)
    function aborted() {
      clearTimeout(timer)
      reject(new ImagePipelineError('CANCELLED', 'The image operation was cancelled.'))
    }
    signal?.addEventListener('abort', aborted, { once: true })
  })
}

function ocrText(value: unknown, field: string, maximumBytes: number): string {
  if (typeof value !== 'string') fail('OCR_PROVIDER_INVALID', field + ' must be a string.')
  const normalized = value.normalize('NFC')
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(normalized)) fail('OCR_PROVIDER_INVALID', field + ' contains forbidden control characters.')
  if (Buffer.byteLength(normalized, 'utf8') > maximumBytes) fail('OCR_RESULT_TOO_LARGE', field + ' exceeds the configured OCR limit.')
  return normalized
}

export class ImagePipeline {
  readonly evidence: EvidenceStoreLike
  readonly providers: Record<string, OcrProvider>
  readonly defaultProvider?: OcrProviderSelection
  readonly modelRouter?: ModelRouterLike
  readonly maxBytes: number
  readonly maxPixels: number
  readonly maxTotalPixels: number
  readonly maxPages: number
  readonly maxOcrBytes: number
  readonly maxBlocks: number
  readonly timeoutMs: number
  readonly retries: number
  readonly retryDelayMs: number
  readonly degradeOnOcrFailure: boolean
  readonly now: () => number
  readonly nonce: () => string

  constructor(options: ImagePipelineOptions) {
    if (!options?.evidenceStore) fail('EVIDENCE_STORE_REQUIRED', 'An EvidenceStore is required.')
    this.evidence = options.evidenceStore
    this.providers = { ...(options.providers ?? {}) }
    this.defaultProvider = options.defaultProvider
    this.modelRouter = options.modelRouter
    this.maxBytes = integer(options.maxBytes, 25 * 1024 * 1024, 'maxBytes', 1, 1024 * 1024 * 1024)
    this.maxPixels = integer(options.maxPixels, 40_000_000, 'maxPixels', 1, 1_000_000_000)
    this.maxTotalPixels = integer(options.maxTotalPixels, 100_000_000, 'maxTotalPixels', 1, 4_000_000_000)
    this.maxPages = integer(options.maxPages, 32, 'maxPages', 1, 1000)
    this.maxOcrBytes = integer(options.maxOcrBytes, 4 * 1024 * 1024, 'maxOcrBytes', 1, 100 * 1024 * 1024)
    this.maxBlocks = integer(options.maxBlocks, 10_000, 'maxBlocks', 1, 100_000)
    this.timeoutMs = integer(options.timeoutMs, 10_000, 'timeoutMs', 1, 300_000)
    this.retries = integer(options.retries, 2, 'retries', 0, 10)
    this.retryDelayMs = integer(options.retryDelayMs, 25, 'retryDelayMs', 0, 60_000)
    this.degradeOnOcrFailure = options.degradeOnOcrFailure !== false
    this.now = options.now ?? Date.now
    this.nonce = options.nonce ?? (() => 'image-ocr:' + randomUUID())
  }

  private selection(input?: OcrProviderSelection): OcrProviderSelection {
    const selected = input ?? this.defaultProvider ?? { id: 'local-unavailable', kind: 'local', model: 'unavailable', version: 'unavailable', endpoint: 'local' }
    const kind = selected.kind
    if (!['local', 'self-hosted', 'saas', 'custom'].includes(kind)) fail('OCR_PROVIDER_INVALID', 'The provider kind is invalid.')
    return {
      id: text(selected.id, 'provider.id'),
      kind,
      model: text(selected.model, 'provider.model'),
      version: text(selected.version, 'provider.version'),
      endpoint: text(selected.endpoint, 'provider.endpoint', 2048),
      ...(selected.principal ? { principal: selected.principal } : {}),
      ...(selected.policyId ? { policyId: text(selected.policyId, 'provider.policyId') } : {}),
      ...(selected.notAfter === undefined ? {} : { notAfter: integer(selected.notAfter, 0, 'provider.notAfter', 0, Number.MAX_SAFE_INTEGER) }),
    }
  }

  private provider(identity: OcrProviderIdentity): OcrProvider {
    const provider = this.providers[identity.id]
    if (!provider && identity.kind === 'local') return { recognize: async () => { throw new ImagePipelineError('OCR_UNAVAILABLE', 'No local OCR handler is configured.') } }
    if (!provider || typeof provider.recognize !== 'function') fail('OCR_PROVIDER_NOT_FOUND', 'The selected OCR provider is not registered.')
    return provider
  }

  private async route(identity: OcrProviderIdentity, selection: OcrProviderSelection, context: {
    sourceId: string, scopeId: string, uri: string, inspection: ImageInspection
  }): Promise<RoutedProvider> {
    if (identity.kind === 'local') return { identity }
    if (!this.modelRouter) fail('MODEL_ROUTER_REQUIRED', 'Non-local OCR requires a ModelRouter.')
    if (!selection.principal) fail('ROUTE_PRINCIPAL_REQUIRED', 'Non-local OCR requires a verified principal.')
    const payload = {
      schemaVersion: 'image-ocr-route/v1',
      scopeId: context.scopeId,
      sourceId: context.sourceId,
      uri: context.uri,
      imageHash: context.inspection.sha256,
      mimeType: context.inspection.mimeType,
      sizeBytes: context.inspection.sizeBytes,
      model: identity.model,
      modelVersion: identity.version,
      endpoint: identity.endpoint,
    }
    const destination = this.modelRouter.registry.get(identity.id).destination
    const manifest = createRpcEffectManifest({
      principal: selection.principal,
      now: this.now(),
      endpoint: 'image/ocr',
      payload,
      destination,
      registry: {
        'image/ocr': {
          operation: 'execute', dataClass: 'personal_content', targetClass: 'provider', purpose: 'production',
          reversibility: 'reversible', externalEffect: 'network_write',
        },
      },
    })
    const routed = await this.modelRouter.route({
      providerId: identity.id,
      modelId: identity.model,
      capability: 'ocr',
      principal: selection.principal,
      payload,
      manifest,
      endpoint: 'image/ocr',
      policyId: selection.policyId,
      notAfter: selection.notAfter ?? this.now() + 60_000,
      nonce: this.nonce(),
    })
    if (routed.provider.id !== identity.id || routed.provider.kind !== identity.kind
      || routed.model.id !== identity.model || routed.model.version !== identity.version || !routed.model.versionPinned) {
      fail('MODEL_PROVIDER_INVALID', 'ModelRouter returned a different OCR generation.')
    }
    if (!['local', 'loopback', 'none'].includes(routed.destination.kind)
      && routed.destination.canonical_uri !== identity.endpoint) {
      fail('ROUTE_DESTINATION_FORBIDDEN', 'The OCR endpoint does not match the routed destination.')
    }
    const remote = !['local', 'loopback', 'none'].includes(routed.destination.kind)
    if ((identity.kind === 'saas' || remote) && !routed.grant) fail('ROUTE_GRANT_REQUIRED', 'This OCR route requires a RouteGrant.')
    if (routed.grant) {
      if (!this.modelRouter.authority?.consume) fail('ROUTE_GRANT_REQUIRED', 'The RouteGrant cannot be atomically consumed.')
      this.modelRouter.authority.consume({
        grant: routed.grant,
        principal: selection.principal,
        payload,
        manifest: routed.manifest,
        destination: routed.destination,
        now: this.now(),
        action: 'agentos-context.image.ocr',
        scopeId: context.scopeId,
        mutation: () => ({ operation: 'image-ocr', imageHash: context.inspection.sha256, provider: identity.id, model: identity.model }),
      })
    }
    return { identity, ...(routed.grant ? { grant: routed.grant } : {}) }
  }

  private async invoke(provider: OcrProvider, request: Omit<OcrProviderRequest, 'signal'>, parentSignal?: AbortSignal): Promise<OcrProviderResult> {
    if (parentSignal?.aborted) fail('CANCELLED', 'The image operation was cancelled.')
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    let rejectCancellation: ((error: ImagePipelineError) => void) | undefined
    const cancellation = new Promise<never>((_resolve, reject) => {
      rejectCancellation = reject
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        reject(new ImagePipelineError('OCR_TIMEOUT', 'The OCR provider exceeded its deadline.', { retryable: true }))
      }, this.timeoutMs)
    })
    const cancelled = () => {
      controller.abort()
      rejectCancellation?.(new ImagePipelineError('CANCELLED', 'The image operation was cancelled.'))
    }
    parentSignal?.addEventListener('abort', cancelled, { once: true })
    try {
      return await Promise.race([
        Promise.resolve().then(() => provider.recognize({ ...request, signal: controller.signal })),
        cancellation,
      ])
    } catch (error) {
      if (timedOut) throw new ImagePipelineError('OCR_TIMEOUT', 'The OCR provider exceeded its deadline.', { retryable: true, cause: error })
      throw error
    } finally {
      if (timer) clearTimeout(timer)
      parentSignal?.removeEventListener('abort', cancelled)
    }
  }

  private normalizeOcr(result: OcrProviderResult, identity: OcrProviderIdentity, inspection: ImageInspection): NormalizedOcr {
    if (!result || typeof result !== 'object' || Array.isArray(result)) fail('OCR_PROVIDER_INVALID', 'OCR provider returned a non-object result.')
    if ((result.model !== undefined && result.model !== identity.model)
      || (result.version !== undefined && result.version !== identity.version)
      || (result.endpoint !== undefined && result.endpoint !== identity.endpoint)) {
      fail('OCR_PROVIDER_INVALID', 'OCR provider changed the pinned model, version, or endpoint.')
    }
    if (result.blocks !== undefined && (!Array.isArray(result.blocks) || result.blocks.length > this.maxBlocks)) {
      fail('OCR_PROVIDER_INVALID', 'OCR blocks are not a bounded array.')
    }
    const blocks = (result.blocks ?? []).map((block, index): OcrBlockInput => {
      if (!block || typeof block !== 'object' || !Number.isSafeInteger(block.page) || block.page < 1 || block.page > inspection.pageCount) {
        fail('OCR_PROVIDER_INVALID', 'OCR block ' + index + ' has an invalid page number.')
      }
      const value = ocrText(block.text, 'OCR block text', this.maxOcrBytes)
      if (!value.trim()) fail('OCR_PROVIDER_INVALID', 'OCR block text must not be empty.')
      const box = block.bbox
      if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite)
        || box.x < 0 || box.y < 0 || box.width <= 0 || box.height <= 0) {
        fail('OCR_PROVIDER_INVALID', 'OCR block ' + index + ' has an invalid bounding box.')
      }
      const page = inspection.pages[block.page - 1]
      if (box.x + box.width > page.width || box.y + box.height > page.height) {
        fail('OCR_PROVIDER_INVALID', 'OCR block ' + index + ' exceeds its page dimensions.')
      }
      if (block.confidence !== undefined && (!Number.isFinite(block.confidence) || block.confidence < 0 || block.confidence > 1)) {
        fail('OCR_PROVIDER_INVALID', 'OCR block confidence must be between zero and one.')
      }
      return {
        text: value,
        page: block.page,
        bbox: { x: box.x, y: box.y, width: box.width, height: box.height },
        ...(block.confidence === undefined ? {} : { confidence: block.confidence }),
      }
    })
    let normalizedText: string
    if (result.text !== undefined) normalizedText = ocrText(result.text, 'OCR text', this.maxOcrBytes)
    else {
      let previousPage = 0
      normalizedText = blocks.map(block => {
        const separator = previousPage === 0 ? '' : block.page === previousPage ? '\n' : '\n\n'
        previousPage = block.page
        return separator + block.text
      }).join('')
      normalizedText = ocrText(normalizedText, 'OCR text', this.maxOcrBytes)
    }
    if (Buffer.byteLength(normalizedText, 'utf8') + blocks.reduce((sum, block) => sum + Buffer.byteLength(block.text, 'utf8'), 0) > this.maxOcrBytes * 2) {
      fail('OCR_RESULT_TOO_LARGE', 'OCR result exceeds the configured aggregate limit.')
    }
    return { text: normalizedText, blocks }
  }

  private resultFromRevision(revision: EvidenceRevision, inspection: ImageInspection, replay: boolean): ImagePipelineResult {
    const read = this.evidence.readRevision(revision.id)
    const metadata = revision.metadata
    const asset = revision.assets.find(candidate => candidate.kind === 'image' && candidate.blobHash === revision.rawHash)
    if (!asset) fail('EVIDENCE_ASSET_MISSING', 'The image asset is missing from the evidence revision.')
    const completed = metadata.ocr.status === 'completed' && revision.ocrHash && metadata.ocr.generationHash && metadata.ocr.blocks
    return {
      status: completed ? 'completed' : 'degraded',
      duplicate: true,
      replay,
      revision,
      lineage: this.evidence.lineage(revision.id),
      image: { hash: revision.rawHash, inspection, asset },
      ocr: completed ? {
        text: read?.ocrText ?? '',
        blocks: metadata.ocr.blocks ?? [],
        pageCount: inspection.pageCount,
        generationHash: metadata.ocr.generationHash as string,
        recipeHash: metadata.recipeHash,
        assetHash: revision.ocrHash as string,
        metadataHash: revision.metadataHash,
        provider: metadata.ocr.provider,
      } : null,
      error: metadata.ocr.error ?? null,
    }
  }

  private replay(sourceId: string, scopeId: string, uri: string, recipeHash: string, inspection: ImageInspection): ImagePipelineResult | null {
    const revisions = this.evidence.query({ sourceId, scope: scopeId, uri, limit: 1000 })
    const existing = revisions.find(revision => revision.metadata?.recipeHash === recipeHash
      && revision.metadata?.ocr?.status === 'completed' && revision.rawHash === inspection.sha256 && !revision.tombstoned)
    return existing ? this.resultFromRevision(existing, inspection, true) : null
  }

  async ingest(input: ImageIngestInput): Promise<ImagePipelineResult> {
    if (!input || typeof input !== 'object') fail('INVALID_IMAGE_INPUT', 'An image ingest request is required.')
    const bytes = copyBytes(input.bytes)
    const inspection = inspectImage(bytes, input.mimeType, {
      maxBytes: this.maxBytes,
      maxPixels: this.maxPixels,
      maxTotalPixels: this.maxTotalPixels,
      maxPages: this.maxPages,
    })
    const selection = this.selection(input.provider)
    const identity: OcrProviderIdentity = {
      id: selection.id, kind: selection.kind, model: selection.model, version: selection.version, endpoint: selection.endpoint,
    }
    const provider = this.provider(identity)
    const sourceId = text(input.sourceId, 'sourceId', 256)
    const scopeId = text(input.scope ?? input.scopeId, 'scope', 256)
    const uri = text(input.uri, 'uri', 8192)
    this.evidence.registry?.assertActive(sourceId, scopeId)
    const recipeHash = hashCanonical({ schemaVersion: 'image-ocr-recipe/v1', inspectionVersion: 1, imageHash: inspection.sha256, provider: identity })
    if (input.force !== true) {
      const replayed = this.replay(sourceId, scopeId, uri, recipeHash, inspection)
      if (replayed) return replayed
    }
    let normalized: NormalizedOcr | null = null
    let failure: { code: string, attempts: number } | null = null
    for (let attempt = 1; attempt <= this.retries + 1; attempt++) {
      if (input.signal?.aborted) fail('CANCELLED', 'The image operation was cancelled.')
      let routed: RoutedProvider
      try {
        routed = await this.route(identity, selection, { sourceId, scopeId, uri, inspection })
      } catch (error) {
        if (routingError(error)) throw error
        throw new ImagePipelineError(errorCode(error), 'OCR routing failed.', { cause: error })
      }
      try {
        const raw = await this.invoke(provider, {
          image: { bytes: Buffer.from(bytes), sha256: inspection.sha256, mimeType: inspection.mimeType as SupportedImageMimeType, inspection },
          provider: identity,
          attempt,
          ...(routed.grant ? { routeGrant: routed.grant } : {}),
        }, input.signal)
        normalized = this.normalizeOcr(raw, identity, inspection)
        failure = null
        break
      } catch (error) {
        const code = errorCode(error)
        if (code === 'CANCELLED') throw error
        failure = { code, attempts: attempt }
        if (attempt <= this.retries && retryable(error, code)) {
          await sleep(this.retryDelayMs, input.signal)
          continue
        }
        break
      }
    }
    if (!normalized && !this.degradeOnOcrFailure) {
      throw new ImagePipelineError(failure?.code ?? 'OCR_PROVIDER_FAILED', 'OCR failed and degraded ingestion is disabled.')
    }
    const generationHash = normalized ? hashCanonical({ schemaVersion: 'image-ocr-generation/v1', recipeHash, ...normalized }) : null
    const metadata: ImageEvidenceMetadata = {
      schemaVersion: 'image-pipeline/v1',
      recipeHash,
      image: inspection,
      ocr: {
        status: normalized ? 'completed' : 'unavailable',
        sourceImageHash: inspection.sha256,
        provider: identity,
        ...(normalized && generationHash ? {
          generationHash,
          textBytes: Buffer.byteLength(normalized.text, 'utf8'),
          blocks: normalized.blocks,
        } : {}),
        ...(failure ? { error: failure } : {}),
      },
      lineage: { relation: 'ocr-derived-from-image', sourceId, scopeId, uri, imageHash: inspection.sha256 },
    }
    const stored = this.evidence.putRevision({
      sourceId,
      scope: scopeId,
      uri,
      name: input.name ?? 'image',
      raw: bytes,
      mimeType: inspection.mimeType,
      parsedText: null,
      ocrText: normalized?.text ?? null,
      images: [{
        name: input.name ?? 'image', content: bytes, mimeType: inspection.mimeType,
        metadata: { imageHash: inspection.sha256, pageCount: inspection.pageCount, exif: inspection.exif },
      }],
      metadata,
      knownAt: input.knownAt ?? this.now(),
      ...(input.validFrom === undefined ? {} : { validFrom: input.validFrom }),
      ...(input.validTo === undefined ? {} : { validTo: input.validTo }),
    })
    const result = this.resultFromRevision(stored, inspection, false)
    result.duplicate = stored.duplicate === true
    return result
  }

  tombstone(input: Record<string, unknown>): unknown {
    return this.evidence.tombstone(input)
  }

  planSourcePurge(input: string | Record<string, unknown>): EvidencePurgePlan {
    return this.evidence.planSourcePurge(input)
  }

  getPurgePlan(planId: string): EvidencePurgePlan | null {
    return this.evidence.getPurgePlan(planId)
  }
}

export function createImagePipeline(options: ImagePipelineOptions): ImagePipeline {
  return new ImagePipeline(options)
}
