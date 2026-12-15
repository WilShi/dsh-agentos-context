import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { canonicalJson, exists, listFiles, readJson, sha256 } from './common.mjs';
import { NODE_TOOLCHAIN, ELECTRON_TOOLCHAIN, getTarget } from './matrix.mjs';

export const DEFAULT_SOURCE_PATHS = Object.freeze([
  'src', 'src-client', 'tsdown.config.ts', 'tsconfig.json', 'vitest.config.ts',
  'cordis.patch.yml', 'scripts/cross-platform',
]);
export const DEFAULT_LOCKFILES = Object.freeze(['package-lock.json', 'pnpm-lock.yaml']);

async function digestSource(root, sourcePaths) {
  const hash = createHash('sha256');
  const files = [];
  for (const sourcePath of [...sourcePaths].sort()) {
    const absolute = path.resolve(root, sourcePath);
    if (!absolute.startsWith(path.resolve(root) + path.sep)) throw new Error('SOURCE_PATH_OUTSIDE_ROOT: ' + sourcePath);
    if (!await exists(absolute)) {
      hash.update('missing\0' + sourcePath + '\0');
      continue;
    }
    const stat = await fs.lstat(absolute);
    if (stat.isSymbolicLink()) throw new Error('SOURCE_SYMLINK_NOT_ALLOWED: ' + sourcePath);
    const names = stat.isDirectory() ? await listFiles(absolute) : [''];
    for (const name of names) {
      const file = name ? path.join(absolute, name) : absolute;
      const rel = path.posix.join(sourcePath.replaceAll(path.sep, '/'), name);
      const bytes = await fs.readFile(file);
      hash.update(rel).update(Buffer.from([0])).update(bytes).update(Buffer.from([0]));
      files.push({ path: rel, sha256: sha256(bytes), bytes: bytes.length });
    }
  }
  return { algorithm: 'sha256', digest: hash.digest('hex'), fileCount: files.length, roots: [...sourcePaths].sort() };
}

export async function collectReproducibility({
  root, target, sourcePaths = DEFAULT_SOURCE_PATHS, lockfiles = DEFAULT_LOCKFILES,
  env = process.env, buildCommand = 'npm run build', sourceDateEpoch = env.SOURCE_DATE_EPOCH ?? '0',
}) {
  getTarget(target);
  if (!/^\d+$/u.test(String(sourceDateEpoch))) throw new Error('SOURCE_DATE_EPOCH_MUST_BE_INTEGER');
  const locks = [];
  for (const name of lockfiles) {
    const file = path.join(root, name);
    if (!await exists(file)) throw new Error('LOCKFILE_MISSING: ' + name);
    const bytes = await fs.readFile(file);
    if (!bytes.length) throw new Error('LOCKFILE_EMPTY: ' + name);
    locks.push({ path: name, sha256: sha256(bytes), bytes: bytes.length });
  }
  locks.sort((a, b) => a.path.localeCompare(b.path));
  const source = await digestSource(root, sourcePaths);
  const environment = {
    node: process.version,
    nodeAbi: process.versions.modules,
    npm: env.npm_version ?? 'unreported',
    host: process.platform + '-' + process.arch,
    target,
    nodeToolchain: NODE_TOOLCHAIN,
    electronToolchain: ELECTRON_TOOLCHAIN,
    sourceDateEpoch: String(sourceDateEpoch),
    buildCommand,
    locale: 'C', timezone: 'UTC',
  };
  const lockDigest = sha256(canonicalJson(locks));
  const environmentDigest = sha256(canonicalJson(environment));
  return { source, lockfiles: locks, lockDigest, environment, environmentDigest };
}

export async function createReleaseManifestInput({
  root, target, releaseKind, artifact, payloadHash, reproducibility, vendor, validation,
  localRelease = null, distributionEvidence = null,
}) {
  const pkg = await readJson(path.join(root, 'package.json'));
  if (!['LocalRelease', 'DistributionRelease', 'DevelopmentRelease'].includes(releaseKind)) throw new Error('INVALID_RELEASE_KIND');
  if (!artifact?.sha256 || !payloadHash) throw new Error('HASH_INPUT_REQUIRED');
  return {
    schema: 'agentos-release-manifest-input/v1',
    package: { name: pkg.name, version: pkg.version },
    target, releaseKind, reproducibility,
    preSignPayload: { algorithm: 'sha256', sha256: payloadHash },
    artifact: { path: path.basename(artifact.path), sha256: artifact.sha256, bytes: artifact.bytes },
    validation, vendor,
    localRelease, distributionEvidence,
    signer: {
      status: 'AwaitingFinalReleaseSigner',
      expectedInput: 'Verify every hash and Passed evidence item; sign this canonical JSON externally.',
      privateKeysIncluded: false,
    },
  };
}
