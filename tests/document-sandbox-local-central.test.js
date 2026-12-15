import test from 'node:test'
import assert from 'node:assert/strict'
import { assertSafeArchive } from '../src/document-sandbox.ts'

function crc32(bytes) { let value = 0xffffffff; for (const byte of bytes) { value ^= byte; for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0) } return (value ^ 0xffffffff) >>> 0 }
function mismatchedZip() {
  const name = Buffer.from('ok.txt'), evil = Buffer.from('../evil'), data = Buffer.from('x')
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc32(data), 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(evil.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(0, 42)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(local.length + evil.length + data.length, 16)
  return Buffer.concat([local, evil, data, central, name, end])
}
test('archive local filename and central filename must match exactly', () => {
  assert.throws(() => assertSafeArchive(mismatchedZip()), { code: 'ARCHIVE_FILENAME_MISMATCH' })
})
