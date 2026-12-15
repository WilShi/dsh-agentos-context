import { promises as fs } from 'node:fs';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { canonicalJson, hashDirectory, listFiles, readJson, sha256 } from './common.mjs';
import { getTarget } from './matrix.mjs';

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const u16 = value => { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b; };
const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); return b; };
const RESERVED_WINDOWS = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
const SECRET_NAME = /(?:^|\/)(?:\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)|credentials?\.json|[^\/]+\.(?:pem|p12|pfx|key))$/iu;
const USER_DB = /\.(?:db|sqlite|sqlite3|db3)(?:-(?:shm|wal|journal))?$/iu;
const SECRET_CONTENT = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/u,
  /\bsk-[A-Za-z0-9_-]{20,}\b/u,
  /["']?(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)["']?\s*[:=]\s*["'][^"'\r\n]{12,}["']/iu,
];

export function validateArchivePath(input, { maxBytes = 240 } = {}) {
  if (typeof input !== 'string' || !input.length) throw new Error('PATH_EMPTY');
  if (input.includes('\\')) throw new Error('PATH_BACKSLASH_AMBIGUITY: ' + input);
  if (input !== input.normalize('NFC')) throw new Error('PATH_NOT_NFC: ' + input);
  if (/^[\/]/u.test(input) || /^[A-Za-z]:/u.test(input)) throw new Error('PATH_ABSOLUTE: ' + input);
  if (/[\0-\x1f\x7f]/u.test(input)) throw new Error('PATH_CONTROL_CHARACTER');
  if (Buffer.byteLength(input, 'utf8') > maxBytes) throw new Error('PATH_TOO_LONG: ' + Buffer.byteLength(input, 'utf8'));
  const parts = input.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') throw new Error('PATH_TRAVERSAL_OR_EMPTY: ' + input);
    if (part.endsWith('.') || part.endsWith(' ')) throw new Error('PATH_WINDOWS_TRAILING: ' + input);
    if (RESERVED_WINDOWS.test(part)) throw new Error('PATH_WINDOWS_RESERVED: ' + input);
    if (part.includes(':')) throw new Error('PATH_ADS_OR_DRIVE: ' + input);
    if (Buffer.byteLength(part, 'utf8') > 120) throw new Error('PATH_COMPONENT_TOO_LONG: ' + part);
  }
  return input;
}

export function assertNoPathCollisions(paths) {
  const seen = new Map();
  for (const original of paths) {
    const normalized = validateArchivePath(original);
    const key = normalized.toLocaleLowerCase('en-US');
    if (seen.has(key)) throw new Error('PATH_CASE_OR_UNICODE_COLLISION: ' + seen.get(key) + ' <> ' + original);
    seen.set(key, original);
  }
}

function machoArchitectures(bytes) {
  if (bytes.length < 8) return [];
  const u32le = offset => bytes.readUInt32LE(offset);
  const u32be = offset => bytes.readUInt32BE(offset);
  const cpuName = cpu => cpu === 0x0100000c ? 'arm64' : cpu === 0x01000007 ? 'x64' : 'unknown-' + cpu;
  const magic = u32le(0);
  if (magic === 0xfeedfacf || magic === 0xfeedface) return [cpuName(u32le(4))];
  if (u32be(0) === 0xfeedfacf || u32be(0) === 0xfeedface) return [cpuName(u32be(4))];
  if (u32be(0) === 0xcafebabe || u32be(0) === 0xcafebabf) {
    const fat64 = u32be(0) === 0xcafebabf;
    const count = u32be(4);
    if (count > 64) throw new Error('MACHO_FAT_ARCH_COUNT_INVALID');
    const result = [];
    for (let i = 0; i < count; i++) result.push(cpuName(u32be(8 + i * (fat64 ? 32 : 20))));
    return result;
  }
  return [];
}
function peArchitectures(bytes) {
  if (bytes.length < 0x40 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return [];
  const offset = bytes.readUInt32LE(0x3c);
  if (offset + 6 > bytes.length || bytes.toString('ascii', offset, offset + 4) !== 'PE\0\0') throw new Error('PE_HEADER_INVALID');
  const machine = bytes.readUInt16LE(offset + 4);
  return [machine === 0xaa64 ? 'arm64' : machine === 0x8664 ? 'x64' : machine === 0x14c ? 'x86' : 'unknown-' + machine];
}
export function binaryArchitectures(bytes) { return [...machoArchitectures(bytes), ...peArchitectures(bytes)]; }

export async function validatePayload(root, targetId, { requirePortableMetadata = true } = {}) {
  const target = getTarget(targetId);
  const files = await listFiles(root);
  assertNoPathCollisions(files);
  const errors = [], binaries = [];
  let metadata = null;
  for (const rel of files) {
    if (SECRET_NAME.test(rel)) errors.push('secret-file:' + rel);
    if (USER_DB.test(rel)) errors.push('user-database:' + rel);
    const bytes = await fs.readFile(path.join(root, rel));
    if (bytes.length <= 8 * 1024 * 1024 && !target.nativeExtensions.some(ext => rel.endsWith(ext))) {
      const text = bytes.toString('utf8');
      for (const pattern of SECRET_CONTENT) if (pattern.test(text)) errors.push('secret-content:' + rel + ':' + pattern.source);
    }
    const architectures = binaryArchitectures(bytes);
    if (architectures.length) {
      if (!architectures.includes(target.arch)) errors.push('wrong-architecture:' + rel + ':' + architectures.join(','));
      binaries.push({ path: rel, architectures, sha256: sha256(bytes) });
    } else if (target.nativeExtensions.some(ext => rel.endsWith(ext))) {
      // Electron .node/.dylib/.dll files must never be opaque placeholders.
      if (rel.endsWith('.node') || rel.endsWith('.dylib') || rel.endsWith('.dll') || rel.endsWith('.exe')) {
        errors.push('unrecognized-native-binary:' + rel);
      }
    }
  }
  if (requirePortableMetadata) {
    try {
      metadata = await readJson(path.join(root, 'payload.json'));
      if (metadata.schema !== 'agentos-portable-payload/v1') errors.push('payload-schema');
      if (metadata.target !== targetId || metadata.os !== target.os || metadata.arch !== target.arch) errors.push('payload-target-mismatch');
      if (metadata.nodeAbi !== target.nodeAbi || metadata.electronAbi !== target.electron.abi) errors.push('payload-abi-mismatch');
    } catch (error) { errors.push('payload-metadata:' + error.message); }
  }
  if (!files.length) errors.push('empty-payload');
  if (errors.length) throw new Error('ARTIFACT_VALIDATION_FAILED: ' + errors.join('; '));
  const inventory = await hashDirectory(root);
  return { ok: true, target: targetId, fileCount: files.length, bytes: inventory.files.reduce((n, file) => n + file.bytes, 0), payloadSha256: inventory.digest, files: inventory.files, binaries, metadata };
}

/** Deterministic ZIP: sorted UTF-8 names, fixed DOS timestamp, normalized modes. */
export async function writeDeterministicZip(sourceRoot, destination, { compress = true } = {}) {
  const names = await listFiles(sourceRoot);
  assertNoPathCollisions(names);
  const localParts = [], centralParts = [];
  let offset = 0;
  for (const name of names) {
    const nameBytes = Buffer.from(name, 'utf8');
    const input = await fs.readFile(path.join(sourceRoot, name));
    const compressed = compress ? deflateRawSync(input, { level: 9 }) : input;
    const data = compressed.length < input.length ? compressed : input;
    const method = data === input ? 0 : 8;
    const mode = ((await fs.stat(path.join(sourceRoot, name))).mode & 0o111) ? 0o755 : 0o644;
    const crc = crc32(input);
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0x800), u16(method), u16(0), u16(33),
      u32(crc), u32(data.length), u32(input.length), u16(nameBytes.length), u16(0), nameBytes,
    ]);
    localParts.push(local, data);
    centralParts.push(Buffer.concat([
      u32(0x02014b50), u16((3 << 8) | 20), u16(20), u16(0x800), u16(method), u16(0), u16(33),
      u32(crc), u32(data.length), u32(input.length), u16(nameBytes.length), u16(0), u16(0),
      u16(0), u16(0), u32((0o100000 | mode) << 16), u32(offset), nameBytes,
    ]));
    offset += local.length + data.length;
  }
  const central = Buffer.concat(centralParts);
  const end = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(names.length), u16(names.length),
    u32(central.length), u32(offset), u16(0),
  ]);
  if (names.length > 65535 || offset + central.length > 0xffffffff) throw new Error('ZIP64_REQUIRED_BUT_NOT_SUPPORTED');
  const bytes = Buffer.concat([...localParts, central, end]);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, bytes);
  return { path: destination, bytes: bytes.length, sha256: sha256(bytes), entries: names.length };
}

export function readZip(bytes) {
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ZIP_EOCD_MISSING');
  const count = bytes.readUInt16LE(eocd + 10);
  const centralSize = bytes.readUInt32LE(eocd + 12);
  let cursor = bytes.readUInt32LE(eocd + 16);
  if (cursor + centralSize !== eocd) throw new Error('ZIP_CENTRAL_DIRECTORY_INVALID');
  const entries = [], names = [];
  for (let index = 0; index < count; index++) {
    if (bytes.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP_CENTRAL_ENTRY_INVALID');
    const flags = bytes.readUInt16LE(cursor + 8), method = bytes.readUInt16LE(cursor + 10);
    const expectedCrc = bytes.readUInt32LE(cursor + 16);
    const compressedSize = bytes.readUInt32LE(cursor + 20), size = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28), extraLength = bytes.readUInt16LE(cursor + 30), commentLength = bytes.readUInt16LE(cursor + 32);
    const external = bytes.readUInt32LE(cursor + 38), localOffset = bytes.readUInt32LE(cursor + 42);
    if (flags & 1 || flags & 0x40) throw new Error('ZIP_ENCRYPTION_NOT_ALLOWED');
    if (![0, 8].includes(method)) throw new Error('ZIP_COMPRESSION_UNSUPPORTED: ' + method);
    const name = bytes.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    validateArchivePath(name);
    names.push(name);
    if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP_LOCAL_ENTRY_INVALID');
    const localNameLength = bytes.readUInt16LE(localOffset + 26), localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const localFlags = bytes.readUInt16LE(localOffset + 6), localMethod = bytes.readUInt16LE(localOffset + 8), localCrc = bytes.readUInt32LE(localOffset + 14), localCompressedSize = bytes.readUInt32LE(localOffset + 18), localSize = bytes.readUInt32LE(localOffset + 22);
    const localName = bytes.toString('utf8', localOffset + 30, localOffset + 30 + localNameLength);
    if (localNameLength !== nameLength || localName !== name) throw new Error('ZIP_LOCAL_CENTRAL_NAME_MISMATCH');
    if (localFlags !== flags || localMethod !== method) throw new Error('ZIP_LOCAL_CENTRAL_METADATA_MISMATCH: ' + name);
    if ((flags & 8) === 0 && (localCompressedSize !== compressedSize || localSize !== size || localCrc !== expectedCrc)) throw new Error('ZIP_LOCAL_CENTRAL_SIZE_OR_CRC_MISMATCH: ' + name);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const centralDirectoryOffset = bytes.readUInt32LE(eocd + 16);
    if (start + compressedSize > centralDirectoryOffset || size > 512 * 1024 * 1024) throw new Error('ZIP_ENTRY_SIZE_INVALID');
    const compressed = bytes.subarray(start, start + compressedSize);
    const content = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: size + 1 });
    if (content.length !== size || crc32(content) !== expectedCrc) throw new Error('ZIP_ENTRY_CRC_OR_SIZE_MISMATCH: ' + name);
    entries.push({ name, bytes: content, mode: (external >>> 16) & 0o777, sha256: sha256(content) });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  assertNoPathCollisions(names);
  return entries;
}

export async function extractZip(archive, destination) {
  const entries = readZip(await fs.readFile(archive));
  let total = 0;
  for (const entry of entries) {
    total += entry.bytes.length;
    if (total > 2 * 1024 * 1024 * 1024) throw new Error('ZIP_TOTAL_SIZE_LIMIT');
    const output = path.resolve(destination, ...entry.name.split('/'));
    if (!output.startsWith(path.resolve(destination) + path.sep)) throw new Error('ZIP_EXTRACTION_ESCAPE');
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, entry.bytes, { mode: entry.mode & 0o111 ? 0o755 : 0o644 });
  }
  return entries;
}

export async function validateArchive(archive, targetId) {
  const entries = readZip(await fs.readFile(archive));
  const temporary = path.join(path.dirname(archive), '.validate-' + process.pid + '-' + Date.now());
  await fs.mkdir(temporary, { recursive: true });
  try {
    for (const entry of entries) {
      const file = path.join(temporary, ...entry.name.split('/'));
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, entry.bytes, { mode: entry.mode & 0o111 ? 0o755 : 0o644 });
    }
    const validation = await validatePayload(temporary, targetId);
    return { ...validation, archiveSha256: sha256(await fs.readFile(archive)), archiveBytes: (await fs.stat(archive)).size };
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}
