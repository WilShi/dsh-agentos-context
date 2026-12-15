import test from 'node:test'
import assert from 'node:assert/strict'
import { readZip } from '../scripts/cross-platform/artifact.mjs'

function crc32(bytes) { let value = 0xffffffff; for (const byte of bytes) { value ^= byte; for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0) } return (value ^ 0xffffffff) >>> 0 }
function zip(entries) {
  const local = [], central = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name), data = Buffer.from(entry.data ?? ''), compressedSize = entry.compressedSize ?? data.length, uncompressedSize = entry.uncompressedSize ?? data.length
    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0); localHeader.writeUInt16LE(20, 4); localHeader.writeUInt16LE(entry.flags ?? 0, 6); localHeader.writeUInt16LE(entry.method ?? 0, 8)
    localHeader.writeUInt32LE(crc32(data), 14); localHeader.writeUInt32LE(compressedSize, 18); localHeader.writeUInt32LE(uncompressedSize, 22); localHeader.writeUInt16LE(name.length, 26)
    local.push(localHeader, name, data)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(20, 6); header.writeUInt16LE(entry.flags ?? 0, 8); header.writeUInt16LE(entry.method ?? 0, 10)
    header.writeUInt32LE(crc32(data), 16); header.writeUInt32LE(compressedSize, 20); header.writeUInt32LE(uncompressedSize, 24); header.writeUInt16LE(name.length, 28); header.writeUInt32LE(offset, 42)
    central.push(header, name)
    offset += localHeader.length + name.length + data.length
  }
  const centralBytes = Buffer.concat(central), eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(centralBytes.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, centralBytes, eocd])
}
test('release ZIP rejects local/central filename and metadata differentials', () => {
  const malicious = zip([{ name: 'ok.txt', data: 'x' }])
  malicious.write('../evil', 30, 'utf8')
  malicious.writeUInt16LE(7, 26)
  assert.throws(() => readZip(malicious), { message: /ZIP_LOCAL_CENTRAL_NAME_MISMATCH/u })
  const methodMismatch = zip([{ name: 'ok.txt', data: 'x' }])
  methodMismatch.writeUInt16LE(8, 8)
  assert.throws(() => readZip(methodMismatch), { message: /ZIP_LOCAL_CENTRAL_METADATA_MISMATCH/u })
  const sizeMismatch = zip([{ name: 'ok.txt', data: 'x' }])
  sizeMismatch.writeUInt32LE(2, 22)
  assert.throws(() => readZip(sizeMismatch), { message: /ZIP_LOCAL_CENTRAL_SIZE_OR_CRC_MISMATCH/u })
})
