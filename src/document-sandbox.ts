import { assertSafeFilename } from './context/filesystem-policy.ts'
import { ContextError } from './context/errors.js'

class DocumentSandboxError extends ContextError {
  constructor(code: string, message: string) {
    super('INVALID_INPUT')
    this.name = 'DocumentSandboxError'
    this.message = message
    Object.defineProperty(this, 'code', { value: code, enumerable: true, configurable: true })
  }
}
function fail(code: string, message: string): never { throw new DocumentSandboxError(code, message) }
const EOCD = Buffer.from([0x50, 0x4b, 0x05, 0x06])
const CENTRAL = 0x02014b50, LOCAL = 0x04034b50
const NESTED = /\.(?:zip|docx|xlsx|pptx|odt|ods|odp|jar)$/iu
const CRC_TABLE = Array.from({ length: 256 }, (_, value) => { let current = value; for (let bit = 0; bit < 8; bit++) current = (current >>> 1) ^ (current & 1 ? 0xedb88320 : 0); return current >>> 0 })
function crc32(bytes: Uint8Array): number { let value = 0xffffffff; for (const byte of bytes) value = (value >>> 8) ^ CRC_TABLE[(value ^ byte) & 0xff]; return (value ^ 0xffffffff) >>> 0 }

function safeArchiveName(name: string): void {
  if (!name || name.includes('\0') || name.includes(':') || name.startsWith('/') || name.startsWith('\\') || /^[a-zA-Z]:/u.test(name)) fail('ARCHIVE_TRAVERSAL_FORBIDDEN', 'Archive path is not a safe relative path')
  const normalized = name.normalize('NFC')
  for (const segment of normalized.split('/')) {
    if (segment === '..') fail('ARCHIVE_TRAVERSAL_FORBIDDEN', 'Archive parent traversal is forbidden')
    try { assertSafeFilename(segment) } catch { fail('ARCHIVE_FILENAME_INVALID', 'Archive filename is not supported by the target filesystem')
    }
  }
  if (NESTED.test(normalized)) fail('ARCHIVE_NESTED_FORBIDDEN', 'Nested archive expansion is forbidden')
}

export function assertSafeArchive(bytes: Uint8Array, options: { maxEntries?: number, maxUncompressedBytes?: number, maxEntryBytes?: number, maxRatio?: number } = {}) {
  const buffer = Buffer.from(bytes)
  const maxEntries = options.maxEntries ?? 256, maxTotal = options.maxUncompressedBytes ?? 64 * 1024 * 1024, maxEntry = options.maxEntryBytes ?? 16 * 1024 * 1024, maxRatio = options.maxRatio ?? 200
  const eocd = buffer.lastIndexOf(EOCD)
  if (eocd < 0 || eocd + 22 > buffer.length) fail('ARCHIVE_STRUCTURE_INVALID', 'ZIP end of central directory is missing')
  const disk = buffer.readUInt16LE(eocd + 4), centralDisk = buffer.readUInt16LE(eocd + 6), entriesOnDisk = buffer.readUInt16LE(eocd + 8), entriesTotal = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12), centralOffset = buffer.readUInt32LE(eocd + 16), commentLength = buffer.readUInt16LE(eocd + 20)
  if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== entriesTotal || entriesTotal > maxEntries || centralOffset + centralSize > eocd || eocd + 22 + commentLength !== buffer.length) fail('ARCHIVE_STRUCTURE_INVALID', 'ZIP central directory is inconsistent')
  let offset = centralOffset, total = 0
  for (let index = 0; index < entriesTotal; index++) {
    if (offset + 46 > centralOffset + centralSize || buffer.readUInt32LE(offset) !== CENTRAL) fail('ARCHIVE_STRUCTURE_INVALID', 'ZIP central entry is invalid')
    const flags = buffer.readUInt16LE(offset + 8), method = buffer.readUInt16LE(offset + 10), compressedSize = buffer.readUInt32LE(offset + 20), uncompressedSize = buffer.readUInt32LE(offset + 24)
    const nameLength = buffer.readUInt16LE(offset + 28), extraLength = buffer.readUInt16LE(offset + 30), commentLengthEntry = buffer.readUInt16LE(offset + 32), diskStart = buffer.readUInt16LE(offset + 34), externalAttrs = buffer.readUInt32LE(offset + 38), localOffset = buffer.readUInt32LE(offset + 42)
    if ((flags & 1) !== 0) fail('ARCHIVE_ENCRYPTED_FORBIDDEN', 'Encrypted archive entries are forbidden')
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || entriesTotal === 0xffff) fail('ARCHIVE_ZIP64_FORBIDDEN', 'ZIP64 is not accepted by the bounded parser')
    if (![0, 8].includes(method)) fail('ARCHIVE_STRUCTURE_INVALID', 'Archive compression method is unsupported')
    if (diskStart !== 0 || localOffset >= centralOffset || localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL) fail('ARCHIVE_STRUCTURE_INVALID', 'Archive local header is invalid')
    if ((externalAttrs >>> 16 & 0xf000) === 0xa000) fail('ARCHIVE_TRAVERSAL_FORBIDDEN', 'Archive symbolic links are forbidden')
    const localNameLength = buffer.readUInt16LE(localOffset + 26), localExtraLength = buffer.readUInt16LE(localOffset + 28), localFlags = buffer.readUInt16LE(localOffset + 6), localMethod = buffer.readUInt16LE(localOffset + 8), localCompressedSize = buffer.readUInt32LE(localOffset + 18), localUncompressedSize = buffer.readUInt32LE(localOffset + 22), localCrc = buffer.readUInt32LE(localOffset + 14), centralCrc = buffer.readUInt32LE(offset + 16)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    if (localNameLength !== nameLength) fail('ARCHIVE_FILENAME_MISMATCH', 'Archive local and central filename lengths differ')
    if (localFlags !== flags || localMethod !== method || dataStart > centralOffset || dataStart + compressedSize > centralOffset) fail('ARCHIVE_STRUCTURE_INVALID', 'Archive local metadata is inconsistent')
    if ((flags & 8) === 0 && (localCompressedSize !== compressedSize || localUncompressedSize !== uncompressedSize || localCrc !== centralCrc)) fail('ARCHIVE_STRUCTURE_INVALID', 'Archive local and central sizes or CRC differ')
    const centralNameBytes = buffer.subarray(offset + 46, offset + 46 + nameLength), localNameBytes = buffer.subarray(localOffset + 30, dataStart - localExtraLength)
    if (!centralNameBytes.equals(localNameBytes)) fail('ARCHIVE_FILENAME_MISMATCH', 'Archive local and central filenames differ')
    if (method === 0 && crc32(buffer.subarray(dataStart, dataStart + compressedSize)) !== centralCrc) fail('ARCHIVE_STRUCTURE_INVALID', 'Stored archive CRC does not match')
    const end = offset + 46 + nameLength + extraLength + commentLengthEntry
    if (end > centralOffset + centralSize) fail('ARCHIVE_STRUCTURE_INVALID', 'Archive filename exceeds the central directory')
    let name: string
    try { name = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(offset + 46, offset + 46 + nameLength)) } catch { fail('ARCHIVE_FILENAME_INVALID', 'Archive filename is not valid UTF-8') }
    safeArchiveName(name)
    if (uncompressedSize > maxEntry || total + uncompressedSize > maxTotal || (compressedSize === 0 ? uncompressedSize > 0 : uncompressedSize / compressedSize > maxRatio)) fail('ARCHIVE_BOMB_SUSPECT', 'Archive expansion exceeds the configured safety budget')
    total += uncompressedSize
    offset = end
  }
  if (offset !== centralOffset + centralSize) fail('ARCHIVE_STRUCTURE_INVALID', 'ZIP central directory size mismatch')
  return { entries: entriesTotal, totalUncompressedBytes: total, centralDirectoryBytes: centralSize }
}
