import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { validateArchive, validatePayload, writeDeterministicZip, extractZip } from './artifact.mjs';
import { commandEvidence, exists, fileSha256, hashDirectory, readJson, run, temporaryName, writeJson } from './common.mjs';
import { hostTargetId, getTarget } from './matrix.mjs';
import { assertLocalBinding } from './release.mjs';
import { redactSecrets } from '../../src/secrets.js';

async function readState(root) {
  try {
    const state = await readJson(path.join(root, 'state.json'))
    if (state?.schema !== 'agentos-portable-install-state/v1' || !Array.isArray(state.history ?? [])) throw new Error('INSTALL_STATE_SCHEMA_INVALID')
    return state
  } catch (error) {
    if (error?.code === 'ENOENT') return { schema: 'agentos-portable-install-state/v1', current: null, previous: null, history: [] }
    throw Object.assign(new Error('INSTALL_STATE_UNREADABLE'), { cause: error })
  }
}
async function writeState(root, state) {
  const file = path.join(root, 'state.json');
  const temp = file + '.tmp-' + process.pid;
  await writeJson(temp, state);
  await fs.rename(temp, file);
}
async function optionalSmoke(releaseRoot, target, { required = true, binding = null } = {}) {
  if (!await exists(path.join(releaseRoot, 'smoke.mjs'))) return { status: required ? 'Failed' : 'Pending', reason: 'smoke.mjs missing' };
  if (hostTargetId() !== target) return { status: 'Pending', reason: 'native host is ' + hostTargetId() + ', target is ' + target };
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', NODE_NO_WARNINGS: '1', ELECTRON_RUN_AS_NODE: '' };
  if (binding) {
    env.AGENTOS_DEVICE_ID = binding.device_id;
    env.AGENTOS_DEVICE_GENERATION = String(binding.device_generation);
  }
  const result = await run(process.execPath, ['smoke.mjs'], { cwd: releaseRoot, env, allowFailure: true, timeoutMs: 120000 });
  let probe;
  try { probe = sanitizeProbe(JSON.parse(result.stdout)); } catch {}
  return { status: result.code === 0 ? 'Passed' : 'Failed', runtime: 'node', probe, ...commandEvidence(result), stderr: result.code === 0 ? undefined : redactSecrets(result.stderr.slice(-4000)) };
}

function sanitizeProbe(value, depth = 0) {
  if (depth > 5) return null
  if (typeof value === 'string') return redactSecrets(value).slice(0, 500)
  if (Array.isArray(value)) return value.slice(0, 50).map(item => sanitizeProbe(item, depth + 1))
  if (value && typeof value === 'object') {
    const output = {}
    for (const key of Object.keys(value).slice(0, 64)) output[key] = /key|token|secret|password|credential|authorization|private/iu.test(key) ? '***' : sanitizeProbe(value[key], depth + 1)
    return output
  }
  return value
}

async function validateLocalReleasePayload(releaseRoot, target, binding) {
  const file = path.join(releaseRoot, 'local-release.json')
  if (!await exists(file)) return null
  const local = await readJson(file), definition = getTarget(target)
  if (local?.schema !== undefined && local.schema !== 'agentos-local-release/v1') throw new Error('LOCAL_RELEASE_BINDING_MISMATCH: schema')
  if (local?.kind !== undefined && local.kind !== 'LocalRelease') throw new Error('LOCAL_RELEASE_BINDING_MISMATCH: kind')
  if (local?.target !== undefined && local.target !== target) throw new Error('LOCAL_RELEASE_BINDING_MISMATCH: target')
  if (local?.os !== undefined && local.os !== definition.os) throw new Error('LOCAL_RELEASE_BINDING_MISMATCH: os')
  if (local?.arch !== undefined && local.arch !== definition.arch) throw new Error('LOCAL_RELEASE_BINDING_MISMATCH: arch')
  if (!binding) throw new Error('LOCAL_RELEASE_BINDING_REQUIRED')
  const normalized = { schema: 'agentos-local-release/v1', kind: 'LocalRelease', ...local, target, os: local?.os ?? definition.os, arch: local?.arch ?? definition.arch, sync: local?.sync ?? { enabled: false, allowed: false } }
  assertLocalBinding(normalized, { ...binding, os: binding.os ?? definition.os, arch: binding.arch ?? definition.arch })
  return normalized
}

/** Install/upgrade is transactional: state.json changes only after all checks pass. */
export async function installRelease({ archive, installRoot, target, expectedSha256 = null, upgrade = false, smoke = true, binding = null }) {
  installRoot = await safeUninstallRoot(installRoot)
  const actualSha256 = await fileSha256(archive);
  if (expectedSha256 && actualSha256 !== expectedSha256) throw new Error('ARTIFACT_SHA256_MISMATCH: expected ' + expectedSha256 + ', got ' + actualSha256);
  const before = await readState(installRoot);
  if (upgrade && !before.current) throw new Error('UPGRADE_REQUIRES_EXISTING_INSTALL');
  if (upgrade && before.current.sha256 === actualSha256) throw new Error('UPGRADE_REQUIRES_DIFFERENT_ARTIFACT');
  const validation = await validateArchive(archive, target);
  await fs.mkdir(path.join(installRoot, 'releases'), { recursive: true });
  await fs.mkdir(path.join(installRoot, 'cache'), { recursive: true });
  const releaseRoot = path.join(installRoot, 'releases', actualSha256);
  const temporary = path.join(installRoot, 'releases', '.' + temporaryName('incoming'));
  await fs.mkdir(temporary, { recursive: true });
  let smokeEvidence = { status: 'Pending', reason: 'disabled for synthetic path-only test' };
  let releaseCreated = false;
  let cacheCreated = false;
  let cache;
  try {
    await extractZip(archive, temporary);
    await validatePayload(temporary, target);
    try { await validateLocalReleasePayload(temporary, target, binding) }
    catch (error) { if (smoke) throw new Error('INSTALLED_SMOKE_FAILED: ' + error.message); throw error }
    if (smoke) {
      smokeEvidence = await optionalSmoke(temporary, target, { binding });
      if (smokeEvidence.status !== 'Passed') throw new Error('INSTALLED_SMOKE_FAILED: ' + JSON.stringify(smokeEvidence));
    }
    if (await exists(releaseRoot)) {
      const existing = await validatePayload(releaseRoot, target);
      if (existing.payloadSha256 !== validation.payloadSha256) throw new Error('EXISTING_CONTENT_ADDRESSED_RELEASE_CORRUPT');
      await fs.rm(temporary, { recursive: true, force: true });
    } else { await fs.rename(temporary, releaseRoot); releaseCreated = true; }
    cache = path.join(installRoot, 'cache', actualSha256 + '.zip');
    if (!await exists(cache)) { cacheCreated = true; await fs.copyFile(archive, cache); }
    const history = [actualSha256, ...(before.history ?? []), before.current?.sha256].filter(Boolean).filter((value, index, all) => all.indexOf(value) === index);
    const state = {
      ...before, schema: 'agentos-portable-install-state/v1', target,
      current: { sha256: actualSha256, payloadSha256: validation.payloadSha256, installedAt: new Date().toISOString() },
      previous: before.current ?? before.previous ?? null, history,
    };
    await writeState(installRoot, state);
    return { status: 'Passed', phase: upgrade ? 'upgrade' : 'install', artifactSha256: actualSha256, payloadSha256: validation.payloadSha256, previous: before.current?.sha256 ?? null, smoke: smokeEvidence };
  } catch (error) {
    await fs.rm(temporary, { recursive: true, force: true });
    if (releaseCreated) await fs.rm(releaseRoot, { recursive: true, force: true });
    if (cacheCreated && cache) await fs.rm(cache, { force: true });
    const after = await readState(installRoot);
    if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error('TRANSACTION_STATE_CHANGED_AFTER_FAILURE: ' + error.message);
    throw error;
  }
}

export async function recoverRelease({ installRoot, target, smoke = true, binding = null }) {
  installRoot = await safeUninstallRoot(installRoot)
  const state = await readState(installRoot);
  if (!state.current) throw new Error('RECOVERY_REQUIRES_CURRENT_RELEASE');
  const candidates = [state.current, state.previous].filter(Boolean);
  const failures = [];
  let currentHealthy = false;
  try {
    const root = path.join(installRoot, 'releases', state.current.sha256);
    const installed = await validatePayload(root, target);
    if (installed.payloadSha256 !== state.current.payloadSha256) throw new Error('CURRENT_PAYLOAD_HASH_MISMATCH');
    if (smoke) {
      const result = await optionalSmoke(root, target, { binding });
      if (result.status !== 'Passed') throw new Error('CURRENT_SMOKE_FAILED');
    }
    currentHealthy = true;
  } catch (error) { failures.push('current:' + error.message); }
  if (currentHealthy) return { status: 'Passed', phase: 'recovery', action: 'none-required', artifactSha256: state.current.sha256, failures: [] };
  for (const candidate of candidates) {
    try {
      const cache = path.join(installRoot, 'cache', candidate.sha256 + '.zip');
      if (await fileSha256(cache) !== candidate.sha256) throw new Error('CACHE_HASH_MISMATCH');
      const validation = await validateArchive(cache, target);
      const destination = path.join(installRoot, 'releases', candidate.sha256);
      const temporary = destination + '.recovering-' + process.pid;
      await fs.rm(temporary, { recursive: true, force: true });
      await fs.mkdir(temporary, { recursive: true });
      await extractZip(cache, temporary);
      await validatePayload(temporary, target);
      if (smoke) {
        const result = await optionalSmoke(temporary, target, { binding });
        if (result.status !== 'Passed') throw new Error('RECOVERED_SMOKE_FAILED: ' + JSON.stringify(result));
      }
      const backup = destination + '.previous-' + temporaryName('backup')
      await fs.rm(backup, { recursive: true, force: true })
      let movedOld = false
      try {
        try { await fs.rename(destination, backup); movedOld = true } catch (error) { if (error?.code !== 'ENOENT') throw error }
        await fs.rename(temporary, destination)
        const next = { ...state, current: { ...candidate, payloadSha256: validation.payloadSha256, recoveredAt: new Date().toISOString() } }
        await writeState(installRoot, next)
      } catch (error) {
        if (movedOld) { await fs.rm(destination, { recursive: true, force: true }); await fs.rename(backup, destination) }
        await fs.rm(temporary, { recursive: true, force: true })
        throw error
      }
      try { await fs.rm(backup, { recursive: true, force: true }) } catch { /* keep the previous copy if cleanup fails; committed state stays valid */ }
      return { status: 'Passed', phase: 'recovery', action: candidate.sha256 === state.current.sha256 ? 'restored-current-from-verified-cache' : 'rolled-back-to-previous', artifactSha256: candidate.sha256, failures };
    } catch (error) { failures.push(candidate.sha256 + ':' + error.message); }
  }
  throw new Error('RECOVERY_FAILED: ' + failures.join('; '));
}


async function safeUninstallRoot(value, code = 'UNINSTALL_ROOT_UNSAFE') {
  if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value)) throw new Error('INSTALL_ROOT_REQUIRED')
  const resolved = path.resolve(value)
  if (resolved === path.parse(resolved).root || resolved === os.homedir()) throw new Error(code)
  await assertNotSymlink(resolved)
  const missing = []
  let current = resolved
  while (!await exists(current)) { missing.unshift(path.basename(current)); const parent = path.dirname(current); if (parent === current) break; current = parent }
  const canonicalBase = await fs.realpath(current)
  const canonical = path.join(canonicalBase, ...missing)
  const systemAlias = (resolved.startsWith('/var/') && canonical.startsWith('/private' + resolved)) || (resolved.startsWith('/tmp/') && canonical.startsWith('/private' + resolved))
  if (canonical !== resolved && !systemAlias) throw new Error('UNINSTALL_ROOT_SYMLINK')
  return canonical
}
function assertInside(root, target) {
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error('UNINSTALL_ROOT_UNSAFE')
}
async function assertNotSymlink(target) {
  try { const stat = await fs.lstat(target); if (stat.isSymbolicLink()) throw new Error('UNINSTALL_ROOT_SYMLINK') } catch (error) { if (error?.code !== 'ENOENT') throw error }
}

/** Uninstall preserves data and recovery by default; deletion is explicit and never a secure-erasure claim. */
export async function uninstallRelease({ installRoot, userDataRoot = null, keepRecovery = true, removeReleases = false, removeCache = false, removeUserData = false, confirmation = '' } = {}) {
  const root = await safeUninstallRoot(installRoot)
  await assertNotSymlink(root)
  if ((removeReleases || removeCache) && keepRecovery) throw new Error('UNINSTALL_RECOVERY_CONFLICT')
  if (removeUserData && confirmation !== 'UNINSTALL_DELETE_USER_DATA') throw new Error('UNINSTALL_CONFIRMATION_REQUIRED')
  const userRoot = userDataRoot === null ? null : await safeUninstallRoot(userDataRoot)
  if (removeUserData && !userRoot) throw new Error('UNINSTALL_USER_DATA_ROOT_REQUIRED')
  if (userRoot && userRoot === root) throw new Error('UNINSTALL_ROOT_UNSAFE')
  if (userRoot) await assertNotSymlink(userRoot)
  const before = await readState(root)
  const releases = path.join(root, 'releases'), cache = path.join(root, 'cache')
  assertInside(root, releases); assertInside(root, cache)
  if (removeReleases) await fs.rm(releases, { recursive: true, force: true })
  if (removeCache) await fs.rm(cache, { recursive: true, force: true })
  let userDataRemoved = false
  if (removeUserData) {
    if (!userRoot) throw new Error('UNINSTALL_USER_DATA_ROOT_REQUIRED')
    await fs.rm(userRoot, { recursive: true, force: true })
    userDataRemoved = true
  }
  const next = {
    ...before, current: null, previous: keepRecovery ? before.previous ?? before.current : null,
    history: keepRecovery ? (before.history ?? []) : [],
    uninstalledAt: new Date().toISOString(),
    recoveryAvailable: keepRecovery && !removeCache && !removeReleases,
    uninstall: { preserveUserData: !userDataRemoved, keepRecovery, removeReleases, removeCache, userDataRemoved, secureErase: false },
  }
  await writeState(root, next)
  return { status: 'Passed', phase: 'uninstall', userDataPreserved: !userDataRemoved, recoveryAvailable: next.recoveryAvailable, removed: { releases: removeReleases, cache: removeCache, userData: userDataRemoved }, secureErase: false }
}

/** Real filesystem install/upgrade/recovery with a deterministic synthetic v2. */
export async function runLifecycleSuite({ archive, target, workRoot = null, binding = null, smoke = true }) {
  const temporary = workRoot ?? await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-lifecycle-'));
  const installRoot = path.join(temporary, 'install');
  const userDataRoot = path.join(temporary, 'user-data');
  await fs.mkdir(installRoot, { recursive: true });
  await fs.mkdir(userDataRoot, { recursive: true });
  await fs.writeFile(path.join(userDataRoot, 'synthetic-user-state.json'), '{"owner":"synthetic","preserve":true}\n');
  const userDataBefore = await hashDirectory(userDataRoot);
  try {
    const install = await installRelease({ archive, installRoot, target, smoke, binding });
    const state = await readState(installRoot);
    const currentRoot = path.join(installRoot, 'releases', state.current.sha256);
    const upgradePayload = path.join(temporary, 'upgrade-payload');
    await fs.mkdir(upgradePayload, { recursive: true });
    await extractZip(archive, upgradePayload);
    await writeJson(path.join(upgradePayload, 'synthetic-upgrade.json'), { schema: 'agentos-synthetic-upgrade/v1', from: install.artifactSha256 });
    const upgradeArchive = path.join(temporary, 'synthetic-upgrade.zip');
    const upgradeArtifact = await writeDeterministicZip(upgradePayload, upgradeArchive);
    const upgradeEvidence = await installRelease({ archive: upgradeArchive, installRoot, target, upgrade: true, expectedSha256: upgradeArtifact.sha256, smoke, binding });
    const userDataAfterUpgrade = await hashDirectory(userDataRoot);
    if (userDataAfterUpgrade.digest !== userDataBefore.digest) throw new Error('UPGRADE_CHANGED_USER_DATA');
    const upgradedRoot = path.join(installRoot, 'releases', upgradeArtifact.sha256);
    await fs.writeFile(path.join(upgradedRoot, 'lib', 'recovery-corruption.txt'), 'synthetic damage\n');
    const recovery = await recoverRelease({ installRoot, target, smoke, binding });
    const userDataAfterRecovery = await hashDirectory(userDataRoot);
    if (userDataAfterRecovery.digest !== userDataBefore.digest) throw new Error('RECOVERY_CHANGED_USER_DATA');
    const uninstall = await uninstallRelease({ installRoot, userDataRoot, keepRecovery: true })
    const reinstall = await installRelease({ archive: upgradeArchive, installRoot, target, upgrade: false, expectedSha256: upgradeArtifact.sha256, smoke: false, binding })
    return {
      install, upgrade: { ...upgradeEvidence, syntheticUpgradeFixture: true, userDataPreserved: true },
      recovery: { ...recovery, userDataPreserved: true }, uninstall, reinstall: { ...reinstall, userDataPreserved: true },
      workRoot: workRoot ? temporary : undefined,
    };
  } finally {
    if (!workRoot) await fs.rm(temporary, { recursive: true, force: true });
  }
}
