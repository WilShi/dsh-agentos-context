import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateArchivePath, assertNoPathCollisions, binaryArchitectures, validatePayload, writeDeterministicZip, readZip, extractZip, validateArchive } from '../scripts/cross-platform/artifact.mjs';
import { getTarget, hostTargetId } from '../scripts/cross-platform/matrix.mjs';

async function fixture(t, target = hostTargetId()) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-artifact-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const definition = getTarget(target);
  await fs.mkdir(path.join(root, 'lib'), { recursive: true });
  await fs.writeFile(path.join(root, 'lib', 'index.js'), 'export const ok = true;\n');
  await fs.writeFile(path.join(root, 'payload.json'), JSON.stringify({
    schema: 'agentos-portable-payload/v1', target, os: definition.os, arch: definition.arch,
    nodeAbi: definition.nodeAbi, electronAbi: definition.electron.abi, dependencies: {},
  }));
  return root;
}

test('archive paths handle long safe names, Unicode NFC, case and traversal deterministically', () => {
  const longSafe = 'a'.repeat(110) + '/' + 'b'.repeat(110);
  assert.equal(validateArchivePath(longSafe), longSafe);
  assert.equal(validateArchivePath('目录/café/记忆.json'), '目录/café/记忆.json');
  assert.throws(() => validateArchivePath('cafe\u0301.json'), /PATH_NOT_NFC/u);
  assert.throws(() => validateArchivePath('../escape'), /PATH_TRAVERSAL/u);
  assert.throws(() => validateArchivePath('C:/escape'), /PATH_ABSOLUTE/u);
  assert.throws(() => validateArchivePath('safe\\escape'), /BACKSLASH/u);
  assert.throws(() => validateArchivePath('CON.txt'), /WINDOWS_RESERVED/u);
  assert.throws(() => validateArchivePath('name:stream'), /ADS_OR_DRIVE/u);
  assert.throws(() => validateArchivePath('trailing.'), /WINDOWS_TRAILING/u);
  assert.throws(() => validateArchivePath('a'.repeat(241)), /PATH_TOO_LONG|COMPONENT_TOO_LONG/u);
  assert.throws(() => assertNoPathCollisions(['Readme.md', 'readme.md']), /CASE_OR_UNICODE_COLLISION/u);
  assert.doesNotThrow(() => assertNoPathCollisions(['Readme.md', 'README.zh.md', 'café.json']));
});

test('Mach-O and PE architecture checks reject substituted target binaries', async t => {
  const arm64 = Buffer.alloc(64);
  arm64.writeUInt32LE(0xfeedfacf, 0);
  arm64.writeUInt32LE(0x0100000c, 4);
  assert.deepEqual(binaryArchitectures(arm64), ['arm64']);
  const x64 = Buffer.alloc(64);
  x64.writeUInt32LE(0xfeedfacf, 0);
  x64.writeUInt32LE(0x01000007, 4);
  assert.deepEqual(binaryArchitectures(x64), ['x64']);
  const pe = Buffer.alloc(256);
  pe.write('MZ'); pe.writeUInt32LE(0x80, 0x3c); pe.write('PE\0\0', 0x80, 'ascii'); pe.writeUInt16LE(0x8664, 0x84);
  assert.deepEqual(binaryArchitectures(pe), ['x64']);
  pe.writeUInt16LE(0xaa64, 0x84);
  assert.deepEqual(binaryArchitectures(pe), ['arm64']);

  const root = await fixture(t, 'darwin-x64');
  await fs.writeFile(path.join(root, 'native.node'), arm64);
  await assert.rejects(validatePayload(root, 'darwin-x64'), /wrong-architecture:native.node:arm64/u);
  await fs.writeFile(path.join(root, 'native.node'), x64);
  assert.equal((await validatePayload(root, 'darwin-x64')).binaries[0].architectures[0], 'x64');
});

test('payload scanner blocks private keys, credential assignments and user databases', async t => {
  const root = await fixture(t);
  await fs.writeFile(path.join(root, 'settings.json'), '{"api_key":"super-secret-value-123"}');
  await assert.rejects(validatePayload(root, hostTargetId()), /secret-content:settings.json/u);
  await fs.writeFile(path.join(root, 'settings.json'), '{"public":true}');
  await fs.writeFile(path.join(root, 'user.db'), 'not a real database');
  await assert.rejects(validatePayload(root, hostTargetId()), /user-database:user.db/u);
  await fs.rm(path.join(root, 'user.db'));
  await fs.writeFile(path.join(root, 'vendor.pem'), 'synthetic placeholder');
  await assert.rejects(validatePayload(root, hostTargetId()), /secret-file:vendor.pem/u);
});

test('deterministic ZIP roundtrip validates structure, Unicode, CRC and final hashes', async t => {
  const root = await fixture(t);
  await fs.mkdir(path.join(root, '目录'), { recursive: true });
  await fs.writeFile(path.join(root, '目录', 'café.txt'), 'synthetic Unicode payload\n');
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-zip-'));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const one = path.join(parent, 'one.zip'), two = path.join(parent, 'two.zip');
  const first = await writeDeterministicZip(root, one);
  const second = await writeDeterministicZip(root, two);
  assert.equal(first.sha256, second.sha256);
  assert.deepEqual(await fs.readFile(one), await fs.readFile(two));
  const entries = readZip(await fs.readFile(one));
  assert.ok(entries.some(entry => entry.name === '目录/café.txt'));
  const extracted = path.join(parent, 'extract');
  await extractZip(one, extracted);
  assert.equal(await fs.readFile(path.join(extracted, '目录', 'café.txt'), 'utf8'), 'synthetic Unicode payload\n');
  const validated = await validateArchive(one, hostTargetId());
  assert.equal(validated.ok, true);
  assert.equal(validated.archiveSha256, first.sha256);
  const tampered = await fs.readFile(one);
  const firstDataOffset = 30 + tampered.readUInt16LE(26) + tampered.readUInt16LE(28);
  tampered[firstDataOffset] ^= 1;
  assert.throws(() => readZip(tampered));
});
