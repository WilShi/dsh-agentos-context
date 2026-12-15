import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectReproducibility, createReleaseManifestInput } from '../scripts/cross-platform/reproducible.mjs';

async function reproducibleFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-repro-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'source.js'), 'export const version = 1;\n');
  await fs.writeFile(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}\n');
  await fs.writeFile(path.join(root, 'package.json'), '{"name":"synthetic","version":"1.2.3"}\n');
  return root;
}

test('source, lockfiles and allowlisted environment are independently hashed', async t => {
  const root = await reproducibleFixture(t);
  const options = { root, target: 'darwin-arm64', sourcePaths: ['src'], lockfiles: ['package-lock.json'], sourceDateEpoch: '1700000000', env: {} };
  const first = await collectReproducibility(options);
  const second = await collectReproducibility(options);
  assert.deepEqual(first, second);
  assert.match(first.source.digest, /^[a-f0-9]{64}$/u);
  assert.match(first.lockDigest, /^[a-f0-9]{64}$/u);
  assert.match(first.environmentDigest, /^[a-f0-9]{64}$/u);
  await fs.writeFile(path.join(root, 'src', 'source.js'), 'export const version = 2;\n');
  const changedSource = await collectReproducibility(options);
  assert.notEqual(changedSource.source.digest, first.source.digest);
  assert.equal(changedSource.lockDigest, first.lockDigest);
  await fs.writeFile(path.join(root, 'package-lock.json'), '{"lockfileVersion":3,"changed":true}\n');
  const changedLock = await collectReproducibility(options);
  assert.notEqual(changedLock.lockDigest, first.lockDigest);
  await assert.rejects(collectReproducibility({ ...options, sourceDateEpoch: 'yesterday' }), /SOURCE_DATE_EPOCH/u);
  await assert.rejects(collectReproducibility({ ...options, lockfiles: ['missing.lock'] }), /LOCKFILE_MISSING/u);
});

test('ReleaseManifest input contains pre-sign/final hashes but no absolute paths or private keys', async t => {
  const root = await reproducibleFixture(t);
  const reproducibility = await collectReproducibility({ root, target: 'darwin-arm64', sourcePaths: ['src'], lockfiles: ['package-lock.json'], env: {} });
  const manifest = await createReleaseManifestInput({
    root, target: 'darwin-arm64', releaseKind: 'DevelopmentRelease',
    artifact: { path: '/private/build/output.zip', sha256: 'f'.repeat(64), bytes: 123 },
    payloadHash: 'a'.repeat(64), reproducibility,
    vendor: { status: 'NotRequired' }, validation: { ok: true },
  });
  assert.equal(manifest.artifact.path, 'output.zip');
  assert.equal(manifest.preSignPayload.sha256, 'a'.repeat(64));
  assert.equal(manifest.artifact.sha256, 'f'.repeat(64));
  assert.equal(manifest.signer.status, 'AwaitingFinalReleaseSigner');
  assert.equal(manifest.signer.privateKeysIncluded, false);
  assert.doesNotMatch(JSON.stringify(manifest), /\/private\/build|BEGIN PRIVATE KEY/u);
});
