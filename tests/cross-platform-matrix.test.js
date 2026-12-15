import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TARGET_IDS, TARGETS, NODE_TOOLCHAIN, ELECTRON_TOOLCHAIN, dependencyMatrix, getTarget, hostTargetId, targetDirectory } from '../scripts/cross-platform/matrix.mjs';
import { buildTarget } from '../scripts/cross-platform/build.mjs';
import { planVendorSteps, VendorCredentialError } from '../scripts/cross-platform/vendor.mjs';

test('four target definitions have explicit Node/Electron ABI and isolated directories', () => {
  assert.deepEqual(TARGET_IDS, ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']);
  assert.equal(NODE_TOOLCHAIN.abi, '127');
  assert.equal(ELECTRON_TOOLCHAIN.abi, '136');
  const directories = TARGET_IDS.map(id => targetDirectory('/out', id));
  assert.equal(new Set(directories).size, 4);
  for (const id of TARGET_IDS) {
    const target = getTarget(id);
    assert.equal(target.id, id);
    assert.equal(target.nodeAbi, '127');
    assert.equal(target.electron.abi, '136');
    assert.equal(target.dependencies['better-sqlite3'].strategy, 'target-prebuild-or-rebuild');
    assert.equal(target.dependencies['better-sqlite3'].optional, false);
    assert.equal(target.dependencies['onnxruntime-node'].optional, true);
    assert.equal(target.dependencies['@melandlabs/opencontext'].strategy, 'excluded-by-default');
  }
  assert.throws(() => getTarget('linux-x64'), /UNKNOWN_TARGET/);
  assert.equal(TARGETS['darwin-arm64'].dependencies['sqlite-vec'].packageName, 'sqlite-vec-darwin-arm64');
  assert.equal(TARGETS['darwin-x64'].dependencies['sqlite-vec'].packageName, 'sqlite-vec-darwin-x64');
  assert.equal(TARGETS['win32-x64'].dependencies['sqlite-vec'].packageName, 'sqlite-vec-windows-x64');
  assert.equal(TARGETS['win32-arm64'].dependencies['sqlite-vec'].supported, false);
  assert.equal(dependencyMatrix('win32-arm64')['sqlite-vec'].strategy, 'disable-capability');
});

test('non-native target emits explicit Pending and never copies a host artifact', async t => {
  const out = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-pending-matrix-'));
  t.after(() => fs.rm(out, { recursive: true, force: true }));
  const target = TARGET_IDS.find(id => id !== hostTargetId());
  const evidence = await buildTarget({ target, out, releaseKind: 'DevelopmentRelease', build: false });
  assert.equal(evidence.status, 'Pending');
  assert.match(evidence.reason, /no artifact was built or copied/u);
  assert.equal(evidence.nativeExecution.status, 'Pending');
  assert.equal(evidence.lifecycle.install.status, 'Pending');
  assert.equal(evidence.artifact, null);
  assert.equal(await fs.stat(path.join(out, target, 'evidence.json')).then(() => true), true);
  await assert.rejects(fs.stat(path.join(out, target, 'artifacts')));
  await assert.rejects(fs.stat(path.join(out, hostTargetId())));
});

test('vendor steps are configurable but missing credentials block distribution', () => {
  const local = planVendorSteps('darwin-arm64', 'LocalRelease', {});
  assert.equal(local.status, 'NotRequired');
  assert.throws(() => planVendorSteps('darwin-arm64', 'DistributionRelease', {}), error => {
    assert.ok(error instanceof VendorCredentialError);
    assert.equal(error.code, 'VENDOR_CREDENTIALS_MISSING');
    assert.deepEqual(error.missing, ['AGENTOS_MACOS_SIGN_IDENTITY', 'AGENTOS_NOTARY_KEYCHAIN_PROFILE']);
    return true;
  });
  assert.throws(() => planVendorSteps('win32-arm64', 'DistributionRelease', {}), /AGENTOS_WINDOWS_SIGNTOOL/u);
  const mac = planVendorSteps('darwin-arm64', 'DistributionRelease', {
    AGENTOS_MACOS_SIGN_IDENTITY: 'synthetic-not-a-real-identity',
    AGENTOS_NOTARY_KEYCHAIN_PROFILE: 'synthetic-profile',
  });
  assert.deepEqual(mac.steps, ['codesign', 'codesign-verify', 'notarytool-submit-wait', 'stapler-staple', 'stapler-validate']);
  const windows = planVendorSteps('win32-x64', 'DistributionRelease', {
    AGENTOS_WINDOWS_SIGNTOOL: '/opt/signtool', AGENTOS_WINDOWS_CERT_SHA1: 'ABC123',
  });
  assert.deepEqual(windows.steps, ['signtool-sign-pe', 'signtool-verify-pe']);
});
