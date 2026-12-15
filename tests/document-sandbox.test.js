import test from 'node:test'
import assert from 'node:assert/strict'
import { assertSafeArchive } from '../src/document-sandbox.ts'
import { prepareKnowledgeDocument } from '../src/document-parser.js'

function crc32(bytes) { let value = 0xffffffff; for (const byte of bytes) { value ^= byte; for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0) } return (value ^ 0xffffffff) >>> 0 }
function zip(entries) {
  const local = [], central = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name), data = Buffer.from(entry.data ?? ''), compressedSize = entry.compressedSize ?? data.length, uncompressedSize = entry.uncompressedSize ?? data.length
    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0); localHeader.writeUInt16LE(20, 4); localHeader.writeUInt16LE(entry.flags ?? 0, 6); localHeader.writeUInt16LE(entry.method ?? 0, 8)
    localHeader.writeUInt32LE(crc32(data), 14); localHeader.writeUInt32LE(compressedSize, 18); localHeader.writeUInt32LE(uncompressedSize, 22); localHeader.writeUInt16LE(name.length, 26); localHeader.writeUInt16LE(0, 28)
    local.push(localHeader, name, data)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(20, 6); header.writeUInt16LE(entry.flags ?? 0, 8); header.writeUInt16LE(entry.method ?? 0, 10)
    header.writeUInt32LE(crc32(data), 16); header.writeUInt32LE(compressedSize, 20); header.writeUInt32LE(uncompressedSize, 24); header.writeUInt16LE(name.length, 28)
    header.writeUInt16LE(0, 30); header.writeUInt16LE(0, 32); header.writeUInt16LE(0, 34); header.writeUInt32LE(entry.externalAttrs ?? 0, 38); header.writeUInt32LE(offset, 42)
    central.push(header, name)
    offset += localHeader.length + name.length + data.length
  }
  const centralBytes = Buffer.concat(central), eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(centralBytes.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, centralBytes, eocd])
}

test('archive validator accepts a bounded file and rejects traversal, encryption, nesting and expansion bombs', () => {
  const valid = zip([{ name: 'hello.txt', data: 'hello' }])
  assert.deepEqual(assertSafeArchive(valid), { entries: 1, totalUncompressedBytes: 5, centralDirectoryBytes: 55 })
  assert.throws(() => assertSafeArchive(zip([{ name: '../evil.txt', data: 'x' }])), { code: 'ARCHIVE_TRAVERSAL_FORBIDDEN' })
  assert.throws(() => assertSafeArchive(zip([{ name: 'secret.txt', data: 'x', flags: 1 }])), { code: 'ARCHIVE_ENCRYPTED_FORBIDDEN' })
  assert.throws(() => assertSafeArchive(zip([{ name: 'payload.zip', data: 'PK' }])), { code: 'ARCHIVE_NESTED_FORBIDDEN' })
  assert.throws(() => assertSafeArchive(zip([{ name: 'bomb.txt', data: 'x', compressedSize: 1, uncompressedSize: 1_000_000 }])), { code: 'ARCHIVE_BOMB_SUSPECT' })
  assert.throws(() => assertSafeArchive(Buffer.from('not a zip')), { code: 'ARCHIVE_STRUCTURE_INVALID' })
})

test('malicious document uploads fail before officeparser is invoked', async () => {
  const malicious = zip([{ name: '../evil.txt', data: 'x' }])
  await assert.rejects(prepareKnowledgeDocument({ filename: 'evil.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', dataBase64: malicious.toString('base64') }), { code: 'ARCHIVE_TRAVERSAL_FORBIDDEN' })
})
