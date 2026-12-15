import type { ImagePipeline } from './image-pipeline.ts'

interface SourceItem {
  uri: string
  name?: string
  raw?: Buffer
  mimeType?: string
  deleted?: boolean
  knownAt?: number
  validFrom?: number
  validTo?: number
  parsedText?: string | null
  metadata?: Record<string, unknown>
}

interface SourceFetchResult {
  sourceId: string
  scope: string
  sourceType?: string
  fetchedAtMs?: number
  items: SourceItem[]
  unchanged?: number
  notModified?: boolean
}

interface SourceFetcher {
  fetch(sourceId: string, options?: unknown): Promise<SourceFetchResult>
}

interface ImageAwareOptions {
  fetcher: SourceFetcher
  imagePipeline: ImagePipeline
}

export class ImageAwareSourceFetcher {
  private readonly fetcher: SourceFetcher
  private readonly imagePipeline: ImagePipeline
  constructor(options: ImageAwareOptions) {
    if (!options.fetcher || !options.imagePipeline) throw new Error('fetcher and imagePipeline are required')
    this.fetcher = options.fetcher
    this.imagePipeline = options.imagePipeline
  }

  async fetch(sourceId: string, options?: unknown): Promise<SourceFetchResult & { images: Array<{ uri: string, status: string, revisionId: string, ocr: unknown }> }> {
    const result = await this.fetcher.fetch(sourceId, options)
    const items = []
    const images = []
    for (const item of result.items ?? []) {
      const isImage = !item.deleted && item.raw && typeof item.mimeType === 'string' && item.mimeType.startsWith('image/')
      if (!isImage || !item.raw) { items.push(item); continue }
      const evidence = await this.imagePipeline.ingest({
        bytes: item.raw,
        mimeType: item.mimeType,
        sourceId: result.sourceId,
        scope: result.scope,
        uri: item.uri,
        knownAt: item.knownAt,
        validFrom: item.validFrom,
        validTo: item.validTo,
      })
      images.push({ uri: item.uri, status: evidence.status, revisionId: evidence.revision.id, ocr: evidence.ocr })
    }
    return { ...result, items, images }
  }
}

export function createImageAwareSourceFetcher(options: ImageAwareOptions) { return new ImageAwareSourceFetcher(options) }
