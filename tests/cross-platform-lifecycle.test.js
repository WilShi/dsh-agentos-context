import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeDeterministicZip } from '../scripts/cross-platform/artifact.mjs';
import { installRelease, runLifecycleSuite } from '../scripts/cross-platform/lifecycle.mjs';
import { getTarget, hostTargetId } from '../scripts/cross-platform/matrix.mjs';

async function syntheticArchive(t, { local = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-lifecycle-fixture-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = hostTargetId(), definition = getTarget(target);
  const payload = path.join(root, 'payload');
  await fs.mkdir(path.join(payload, 'lib'), { recursive: true });
  await fs.writeFile(path.join(payload, 'lib', 'index.js'), 'export const synthetic = true;\n');
  await fs.writeFile(path.join(payload, 'payload.json'), JSON.stringify({
    schema: 'agentos-portable-payload/v1', target, os: definition.os, arch: definition.arch,
    nodeAbi: definition.nodeAbi, electronAbi: definition.electron.abi, dependencies: {},
  }));
  await fs.writeFile(path.join(payload, 'smoke.mjs'), [
    "import {readFileSync} from 'node:fs';",
    "const target=JSON.parse(readFileSync('payload.json','utf8'));",
    "if(process.platform!==target.os||process.arch!==target.arch)throw new Error('wrong target');",
    "try{const local=JSON.parse(readFileSync('local-release.json','utf8'));if(process.env.AGENTOS_DEVICE_ID!==local.device_id||process.env.AGENTOS_DEVICE_GENERATION!==String(local.device_generation))throw new Error('wrong binding')}catch(error){if(error.message==='wrong binding')throw error}",
    "console.log('synthetic smoke passed');",
  ].join('\n'));
  if (local) await fs.writeFile(path.join(payload, 'local-release.json'), JSON.stringify({ device_id: 'synthetic-device', device_generation: 3 }));
  const archive = path.join(root, 'artifact.zip');
  const result = await writeDeterministicZip(payload, archive);
  return { root, archive, result, target };
}

test('real install, synthetic upgrade and corruption recovery preserve external user data', async t => {
  const { root, archive, target } = await syntheticArchive(t);
  const result = await runLifecycleSuite({ archive, target, workRoot: path.join(root, 'suite') });
  assert.equal(result.install.status, 'Passed');
  assert.equal(result.install.smoke.status, 'Passed');
  assert.equal(result.upgrade.status, 'Passed');
  assert.equal(result.upgrade.syntheticUpgradeFixture, true);
  assert.equal(result.upgrade.userDataPreserved, true);
  assert.equal(result.recovery.status, 'Passed');
  assert.equal(result.recovery.action, 'restored-current-from-verified-cache');
  assert.equal(result.recovery.userDataPreserved, true);
  const installRoot = path.join(root, 'suite', 'install');
  const state = JSON.parse(await fs.readFile(path.join(installRoot, 'state.json'), 'utf8'));
  assert.equal(state.current.sha256, result.upgrade.artifactSha256);
  assert.equal(state.previous.sha256, result.install.artifactSha256);
  const currentRoot = path.join(installRoot, 'releases', state.current.sha256);
  await assert.rejects(fs.stat(path.join(currentRoot, 'lib', 'recovery-corruption.txt')));
  assert.equal(await fs.readFile(path.join(root, 'suite', 'user-data', 'synthetic-user-state.json'), 'utf8'), '{"owner":"synthetic","preserve":true}\n');
});

test('hash mismatch during upgrade leaves prior state and install untouched', async t => {
  const { root, archive, target, result } = await syntheticArchive(t);
  const installRoot = path.join(root, 'transactional-install');
  const first = await installRelease({ archive, installRoot, target, expectedSha256: result.sha256 });
  assert.equal(first.status, 'Passed');
  const statePath = path.join(installRoot, 'state.json');
  const before = await fs.readFile(statePath, 'utf8');
  await assert.rejects(installRelease({ archive, installRoot, target, upgrade: true, expectedSha256: '0'.repeat(64) }), /ARTIFACT_SHA256_MISMATCH/u);
  assert.equal(await fs.readFile(statePath, 'utf8'), before);
  const current = JSON.parse(before).current.sha256;
  assert.equal(await fs.readFile(path.join(installRoot, 'releases', current, 'lib', 'index.js'), 'utf8'), 'export const synthetic = true;\n');
});

test('installed LocalRelease smoke rejects wrong device binding without committing state', async t => {
  const { root, archive, target } = await syntheticArchive(t, { local: true });
  const installRoot = path.join(root, 'bound-install');
  await assert.rejects(installRelease({ archive, installRoot, target, binding: { device_id: 'wrong-device', device_generation: 3 } }), /INSTALLED_SMOKE_FAILED/u);
  await assert.rejects(fs.stat(path.join(installRoot, 'state.json')), /ENOENT/u);
  const accepted = await installRelease({ archive, installRoot, target, binding: { device_id: 'synthetic-device', device_generation: 3 } });
  assert.equal(accepted.status, 'Passed');
});

test('state commit failure removes newly created release and cache files', async t => {
  const { root, archive, target } = await syntheticArchive(t);
  const installRoot = path.join(root, 'state-commit-failure');
  await fs.mkdir(installRoot, { recursive: true });
  const originalRename = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (String(from).endsWith('state.json.tmp-' + process.pid)) throw new Error('INJECTED_STATE_COMMIT_FAILURE');
    return originalRename(from, to);
  });
  await assert.rejects(installRelease({ archive, installRoot, target, smoke: false }), /INJECTED_STATE_COMMIT_FAILURE/u);
  const releases = await fs.readdir(path.join(installRoot, 'releases'));
  assert.deepEqual(releases.filter(entry => !entry.startsWith('.')), []);
  const cache = await fs.readdir(path.join(installRoot, 'cache'));
  assert.deepEqual(cache, []);
});
