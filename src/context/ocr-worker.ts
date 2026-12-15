import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

export const SUPPORTED_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/tiff'] as const
export type SupportedImageMimeType = typeof SUPPORTED_IMAGE_MIME_TYPES[number]
export type ImageBytes = Uint8Array | ArrayBuffer
export type OcrProviderKind = 'local' | 'self-hosted' | 'saas' | 'custom'

export interface ImageInspectionLimits {
  maxBytes?: number
  maxPixels?: number
  maxTotalPixels?: number
  maxPages?: number
}

export interface ExifMetadata {
  orientation: number | null
  littleEndian: boolean
}

export interface ImagePageInfo {
  page: number
  width: number
  height: number
}

export interface ImageInspection {
  mimeType: SupportedImageMimeType
  sizeBytes: number
  sha256: string
  width: number
  height: number
  pageCount: number
  pages: readonly ImagePageInfo[]
  exif: ExifMetadata | null
}

export interface OcrBoundingBox {
  x: number
  y: number
  width: number
  height: number
}

export interface OcrBlockInput {
  text: string
  page: number
  bbox: OcrBoundingBox
  confidence?: number
}

export interface OcrProviderIdentity {
  id: string
  kind: OcrProviderKind
  model: string
  version: string
  endpoint: string
}

export interface OcrProviderRequest {
  image: {
    bytes: Uint8Array
    sha256: string
    mimeType: SupportedImageMimeType
    inspection: ImageInspection
  }
  provider: OcrProviderIdentity
  attempt: number
  signal: AbortSignal
  routeGrant?: unknown
}

export interface OcrProviderResult {
  text?: string
  blocks?: OcrBlockInput[]
  model?: string
  version?: string
  endpoint?: string
}

export interface OcrProvider {
  recognize(request: OcrProviderRequest): Promise<OcrProviderResult>
}

export class OcrWorkerError extends Error {
  readonly code: string
  readonly retryable: boolean

  constructor(code: string, message: string, options: { retryable?: boolean, cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'OcrWorkerError'
    this.code = code
    this.retryable = options.retryable === true
  }
}

function fail(code: string, message: string): never {
  throw new OcrWorkerError(code, message)
}

function integer(value: number | undefined, fallback: number, field: string, maximum = Number.MAX_SAFE_INTEGER): number {
  const result = value ?? fallback
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) fail('INVALID_IMAGE_LIMIT', field + ' is invalid.')
  return result
}

function bytesOf(value: ImageBytes): Buffer {
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  fail('INVALID_IMAGE_BYTES', 'Image content must be a Uint8Array or ArrayBuffer.')
}

function normalizeMime(value: string | undefined): SupportedImageMimeType | null {
  if (value === undefined) return null
  if (typeof value !== 'string') fail('INVALID_IMAGE_MIME', 'The image MIME type is invalid.')
  const mime = value.split(';', 1)[0].trim().toLowerCase()
  if (!SUPPORTED_IMAGE_MIME_TYPES.includes(mime as SupportedImageMimeType)) fail('IMAGE_MIME_UNSUPPORTED', 'The image MIME type is unsupported.')
  return mime as SupportedImageMimeType
}

function sniff(bytes: Buffer): SupportedImageMimeType {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 42 && bytes[3] === 0)
    || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 42))) return 'image/tiff'
  fail('IMAGE_FORMAT_UNSUPPORTED', 'The image signature is missing or unsupported.')
}

function u16(bytes: Buffer, offset: number, littleEndian: boolean): number {
  if (offset < 0 || offset + 2 > bytes.length) fail('IMAGE_INVALID', 'A 16-bit image field is truncated.')
  return littleEndian ? bytes.readUInt16LE(offset) : bytes.readUInt16BE(offset)
}

function u32(bytes: Buffer, offset: number, littleEndian: boolean): number {
  if (offset < 0 || offset + 4 > bytes.length) fail('IMAGE_INVALID', 'A 32-bit image field is truncated.')
  return littleEndian ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset)
}

function dimension(width: number, height: number, maxPixels: number): number {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) fail('IMAGE_INVALID', 'Image dimensions must be positive integers.')
  if (height > maxPixels || width > Math.floor(maxPixels / height)) fail('IMAGE_DIMENSIONS_EXCEEDED', 'Image dimensions exceed the configured pixel limit.')
  return width * height
}

let crcTable: Uint32Array | null = null
function crc32(bytes: Buffer, start: number, end: number): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let value = n
      for (let bit = 0; bit < 8; bit++) value = (value & 1) ? 0xedb88320 ^ (value >>> 1) : value >>> 1
      crcTable[n] = value >>> 0
    }
  }
  let crc = 0xffffffff
  for (let offset = start; offset < end; offset++) crc = crcTable[(crc ^ bytes[offset]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

interface ParsedTiffIfd {
  width: number | null
  height: number | null
  orientation: number | null
  nextOffset: number
}

function tiffHeader(bytes: Buffer, offset: number): { littleEndian: boolean, firstIfd: number } {
  if (offset < 0 || offset + 8 > bytes.length) fail('IMAGE_INVALID', 'The TIFF/EXIF header is truncated.')
  const byteOrder = bytes.toString('ascii', offset, offset + 2)
  if (byteOrder !== 'II' && byteOrder !== 'MM') fail('IMAGE_INVALID', 'The TIFF/EXIF byte order is invalid.')
  const littleEndian = byteOrder === 'II'
  if (u16(bytes, offset + 2, littleEndian) !== 42) fail('IMAGE_INVALID', 'Only classic TIFF/EXIF is supported.')
  return { littleEndian, firstIfd: u32(bytes, offset + 4, littleEndian) }
}

function parseTiffIfd(bytes: Buffer, base: number, offset: number, littleEndian: boolean): ParsedTiffIfd {
  const absolute = base + offset
  if (offset < 8 || absolute + 2 > bytes.length) fail('IMAGE_INVALID', 'The TIFF/EXIF IFD offset is outside the image.')
  const count = u16(bytes, absolute, littleEndian)
  const entriesEnd = absolute + 2 + count * 12
  if (entriesEnd + 4 > bytes.length) fail('IMAGE_INVALID', 'The TIFF/EXIF IFD entries are truncated.')
  let width: number | null = null
  let height: number | null = null
  let orientation: number | null = null
  for (let index = 0; index < count; index++) {
    const entry = absolute + 2 + index * 12
    const tag = u16(bytes, entry, littleEndian)
    if (![256, 257, 274].includes(tag)) continue
    const type = u16(bytes, entry + 2, littleEndian)
    const values = u32(bytes, entry + 4, littleEndian)
    if (values !== 1 || ![3, 4].includes(type)) fail('IMAGE_INVALID', 'A TIFF/EXIF dimension or orientation field is malformed.')
    const value = type === 3 ? u16(bytes, entry + 8, littleEndian) : u32(bytes, entry + 8, littleEndian)
    if (tag === 256) width = value
    else if (tag === 257) height = value
    else {
      if (value < 1 || value > 8) fail('IMAGE_INVALID', 'The EXIF orientation is invalid.')
      orientation = value
    }
  }
  return { width, height, orientation, nextOffset: u32(bytes, entriesEnd, littleEndian) }
}

function inspectPng(bytes: Buffer, maxPixels: number): { pages: ImagePageInfo[], exif: ExifMetadata | null } {
  let offset = 8
  let width: number | null = null
  let height: number | null = null
  let sawHeader = false
  let sawEnd = false
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) fail('IMAGE_INVALID', 'A PNG chunk header is truncated.')
    const length = bytes.readUInt32BE(offset)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    const chunkEnd = dataEnd + 4
    if (dataEnd < dataStart || chunkEnd > bytes.length) fail('IMAGE_INVALID', 'A PNG chunk exceeds the input size.')
    const type = bytes.toString('ascii', offset + 4, dataStart)
    if (crc32(bytes, offset + 4, dataEnd) !== bytes.readUInt32BE(dataEnd)) fail('IMAGE_INVALID', 'A PNG chunk CRC is invalid.')
    if (!sawHeader) {
      if (type !== 'IHDR' || length !== 13 || offset !== 8) fail('IMAGE_INVALID', 'PNG must start with one IHDR chunk.')
      width = bytes.readUInt32BE(dataStart)
      height = bytes.readUInt32BE(dataStart + 4)
      sawHeader = true
    } else if (type === 'IHDR') fail('IMAGE_INVALID', 'PNG contains duplicate IHDR chunks.')
    offset = chunkEnd
    if (type === 'IEND') {
      if (length !== 0 || offset !== bytes.length) fail('IMAGE_INVALID', 'PNG IEND is malformed or has trailing data.')
      sawEnd = true
      break
    }
  }
  if (!sawHeader || !sawEnd || width === null || height === null) fail('IMAGE_INVALID', 'PNG is missing IHDR or IEND.')
  dimension(width, height, maxPixels)
  return { pages: [{ page: 1, width, height }], exif: null }
}

function inspectTiff(bytes: Buffer, maxPixels: number, maxTotalPixels: number, maxPages: number): { pages: ImagePageInfo[], exif: ExifMetadata | null } {
  const header = tiffHeader(bytes, 0)
  const pages: ImagePageInfo[] = []
  const visited = new Set<number>()
  let offset = header.firstIfd
  let orientation: number | null = null
  let totalPixels = 0
  while (offset !== 0) {
    if (pages.length >= maxPages) fail('IMAGE_PAGES_EXCEEDED', 'The image exceeds the configured page limit.')
    if (visited.has(offset)) fail('IMAGE_INVALID', 'The TIFF IFD chain contains a cycle.')
    visited.add(offset)
    const ifd = parseTiffIfd(bytes, 0, offset, header.littleEndian)
    if (ifd.width === null || ifd.height === null) fail('IMAGE_INVALID', 'A TIFF page is missing dimensions.')
    const pixels = dimension(ifd.width, ifd.height, maxPixels)
    if (totalPixels > maxTotalPixels - pixels) fail('IMAGE_DIMENSIONS_EXCEEDED', 'TIFF pages exceed the total pixel limit.')
    totalPixels += pixels
    pages.push({ page: pages.length + 1, width: ifd.width, height: ifd.height })
    if (pages.length === 1) orientation = ifd.orientation
    offset = ifd.nextOffset
  }
  if (!pages.length) fail('EMPTY_IMAGE', 'The TIFF contains no pages.')
  return { pages, exif: { orientation, littleEndian: header.littleEndian } }
}

function inspectJpeg(bytes: Buffer, maxPixels: number): { pages: ImagePageInfo[], exif: ExifMetadata | null } {
  if (bytes.length < 4 || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) fail('IMAGE_INVALID', 'JPEG is missing its EOI marker.')
  let offset = 2
  let width: number | null = null
  let height: number | null = null
  let orientation: number | null = null
  let littleEndian = true
  const sofMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])
  while (offset < bytes.length - 2) {
    if (bytes[offset] !== 0xff) fail('IMAGE_INVALID', 'JPEG marker alignment is invalid.')
    while (offset < bytes.length && bytes[offset] === 0xff) offset++
    if (offset >= bytes.length) fail('IMAGE_INVALID', 'JPEG marker is truncated.')
    const marker = bytes[offset++]
    if (marker === 0xd9) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) continue
    if (offset + 2 > bytes.length) fail('IMAGE_INVALID', 'JPEG segment length is truncated.')
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) fail('IMAGE_INVALID', 'JPEG segment exceeds the input size.')
    const dataStart = offset + 2
    const dataEnd = offset + length
    if (sofMarkers.has(marker)) {
      if (length < 8 || width !== null) fail('IMAGE_INVALID', 'JPEG frame header is missing or duplicated.')
      height = bytes.readUInt16BE(dataStart + 1)
      width = bytes.readUInt16BE(dataStart + 3)
    } else if (marker === 0xe1 && length >= 8 && bytes.toString('ascii', dataStart, dataStart + 4) === 'Exif'
      && bytes[dataStart + 4] === 0 && bytes[dataStart + 5] === 0) {
      const header = tiffHeader(bytes, dataStart + 6)
      const ifd = parseTiffIfd(bytes, dataStart + 6, header.firstIfd, header.littleEndian)
      orientation = ifd.orientation
      littleEndian = header.littleEndian
    }
    offset = dataEnd
    if (marker === 0xda) break
  }
  if (width === null || height === null) fail('IMAGE_INVALID', 'JPEG has no supported frame dimensions.')
  dimension(width, height, maxPixels)
  return { pages: [{ page: 1, width, height }], exif: orientation === null ? null : { orientation, littleEndian } }
}

function inspectGif(bytes: Buffer, maxPixels: number): { pages: ImagePageInfo[], exif: ExifMetadata | null } {
  if (bytes.length < 14 || bytes[bytes.length - 1] !== 0x3b) fail('IMAGE_INVALID', 'GIF is truncated or missing its trailer.')
  const width = bytes.readUInt16LE(6)
  const height = bytes.readUInt16LE(8)
  dimension(width, height, maxPixels)
  return { pages: [{ page: 1, width, height }], exif: null }
}

function uint24LE(bytes: Buffer, offset: number): number {
  if (offset + 3 > bytes.length) fail('IMAGE_INVALID', 'A WebP dimension is truncated.')
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)
}

function inspectWebp(bytes: Buffer, maxPixels: number): { pages: ImagePageInfo[], exif: ExifMetadata | null } {
  if (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length) fail('IMAGE_INVALID', 'WebP RIFF size does not match the input.')
  let offset = 12
  let width: number | null = null
  let height: number | null = null
  let exif: ExifMetadata | null = null
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) fail('IMAGE_INVALID', 'WebP chunk header is truncated.')
    const type = bytes.toString('ascii', offset, offset + 4)
    const length = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + length
    const next = end + (length % 2)
    if (end < start || next > bytes.length) fail('IMAGE_INVALID', 'WebP chunk exceeds the RIFF container.')
    if (type === 'VP8X' && length >= 10) {
      width = uint24LE(bytes, start + 4) + 1
      height = uint24LE(bytes, start + 7) + 1
    } else if (type === 'VP8 ' && length >= 10 && bytes[start + 3] === 0x9d && bytes[start + 4] === 0x01 && bytes[start + 5] === 0x2a) {
      width = bytes.readUInt16LE(start + 6) & 0x3fff
      height = bytes.readUInt16LE(start + 8) & 0x3fff
    } else if (type === 'VP8L' && length >= 5 && bytes[start] === 0x2f) {
      const bits = bytes.readUInt32LE(start + 1)
      width = (bits & 0x3fff) + 1
      height = ((bits >>> 14) & 0x3fff) + 1
    } else if (type === 'EXIF' && length >= 8) {
      const header = tiffHeader(bytes, start)
      const ifd = parseTiffIfd(bytes, start, header.firstIfd, header.littleEndian)
      exif = { orientation: ifd.orientation, littleEndian: header.littleEndian }
    }
    offset = next
  }
  if (width === null || height === null) fail('IMAGE_INVALID', 'WebP has no supported dimensions.')
  dimension(width, height, maxPixels)
  return { pages: [{ page: 1, width, height }], exif }
}

export function inspectImage(input: ImageBytes, declaredMimeType?: string, limits: ImageInspectionLimits = {}): ImageInspection {
  const bytes = bytesOf(input)
  const maxBytes = integer(limits.maxBytes, 25 * 1024 * 1024, 'maxBytes', 1024 * 1024 * 1024)
  const maxPixels = integer(limits.maxPixels, 40_000_000, 'maxPixels', 1_000_000_000)
  const maxTotalPixels = integer(limits.maxTotalPixels, 100_000_000, 'maxTotalPixels', 4_000_000_000)
  const maxPages = integer(limits.maxPages, 32, 'maxPages', 1000)
  if (!bytes.length) fail('EMPTY_IMAGE', 'Image bytes are empty.')
  if (bytes.length > maxBytes) fail('IMAGE_TOO_LARGE', 'Image bytes exceed the configured size limit.')
  const detected = sniff(bytes)
  const declared = normalizeMime(declaredMimeType)
  if (declared && declared !== detected) fail('IMAGE_MIME_MISMATCH', 'Declared MIME does not match the image signature.')
  let parsed: { pages: ImagePageInfo[], exif: ExifMetadata | null }
  if (detected === 'image/png') parsed = inspectPng(bytes, maxPixels)
  else if (detected === 'image/jpeg') parsed = inspectJpeg(bytes, maxPixels)
  else if (detected === 'image/gif') parsed = inspectGif(bytes, maxPixels)
  else if (detected === 'image/webp') parsed = inspectWebp(bytes, maxPixels)
  else parsed = inspectTiff(bytes, maxPixels, maxTotalPixels, maxPages)
  const pages = Object.freeze(parsed.pages.map(page => Object.freeze({ ...page })))
  return Object.freeze({
    mimeType: detected,
    sizeBytes: bytes.length,
    sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    width: pages[0].width,
    height: pages[0].height,
    pageCount: pages.length,
    pages,
    exif: parsed.exif === null ? null : Object.freeze({ ...parsed.exif }),
  })
}

export interface LocalOcrWorkerOptions {
  available?: () => boolean | Promise<boolean>
  recognize?: (request: OcrProviderRequest) => Promise<OcrProviderResult>
}

/** Local OCR is opt-in: no handler or an unavailable worker never produces synthetic text. */
export class LocalOcrWorker implements OcrProvider {
  private readonly available?: () => boolean | Promise<boolean>
  private readonly handler?: (request: OcrProviderRequest) => Promise<OcrProviderResult>

  constructor(options: LocalOcrWorkerOptions = {}) {
    this.available = options.available
    this.handler = options.recognize
  }

  async recognize(request: OcrProviderRequest): Promise<OcrProviderResult> {
    if (!this.handler || (this.available && !(await this.available()))) {
      throw new OcrWorkerError('OCR_UNAVAILABLE', 'No local OCR worker is available.')
    }
    return this.handler(request)
  }
}
