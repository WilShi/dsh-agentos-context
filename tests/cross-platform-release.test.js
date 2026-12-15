import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalRelease, assertLocalBinding, assertLocalSyncForbidden, evaluateDistributionEvidence, assertDistributionReady, assertFinalReleaseSignerInput } from '../scripts/cross-platform/release.mjs';
import { TARGET_IDS } from '../scripts/cross-platform/matrix.mjs';

test('LocalRelease binds device generation/os/arch and always forbids sync', () => {
  const local = createLocalRelease({ device_id: 'device:test', device_generation: 7, target: 'darwin-arm64', host: 'darwin-arm64' });
  assert.deepEqual([local.os, local.arch], ['darwin', 'arm64']);
  assert.equal(local.sync.enabled, false);
  assert.equal(local.sync.allowed, false);
  assert.equal(assertLocalBinding(local, { device_id: 'device:test', device_generation: 7, os: 'darwin', arch: 'arm64' }), true);
  assert.throws(() => assertLocalBinding(local, { device_id: 'other', device_generation: 7, os: 'darwin', arch: 'arm64' }), /LOCAL_RELEASE_BINDING_MISMATCH:\s*device_id/u);
  assert.throws(() => assertLocalSyncForbidden(local, 'upload'), /LOCAL_RELEASE_SYNC_FORBIDDEN:\s*upload/u);
  assert.throws(() => createLocalRelease({ device_id: 'device:test', device_generation: 1, target: 'win32-x64', host: 'darwin-arm64' }), /REQUIRES_NATIVE_TARGET/u);
  assert.throws(() => createLocalRelease({ device_id: '', device_generation: 1, target: 'darwin-arm64', host: 'darwin-arm64' }), /DEVICE_ID_REQUIRED/u);
});

const fullEvidence = target => ({
  schema: 'agentos-cross-platform-evidence/v1', target, host: target, execution: 'native', releaseKind: 'DistributionRelease', status: 'Passed',
  artifact: { sha256: 'f'.repeat(64) }, preSignPayload: { sha256: 'a'.repeat(64) },
  validation: { ok: true }, nativeExecution: { status: 'Passed' }, electronExecution: { status: 'Passed' },
  application: { kind: 'electron-app', applicationBundle: true },
  provenance: { copiedFromAnotherTarget: false, outputDirectory: target },
  vendor: { status: 'Passed', steps: [{ status: 'Passed' }] },
  lifecycle: { install: { status: 'Passed' }, upgrade: { status: 'Passed' }, recovery: { status: 'Passed' } },
  finalArtifactReverified: true,
});

test('DistributionRelease requires four real Passed evidence records', () => {
  const empty = evaluateDistributionEvidence([]);
  assert.equal(empty.kind, 'DevelopmentRelease');
  assert.equal(empty.distributable, false);
  assert.equal(empty.finalReleaseSigner, 'Blocked');
  assert.deepEqual(empty.targets.map(row => row.status), ['Pending', 'Pending', 'Pending', 'Pending']);
  assert.throws(() => assertDistributionReady(empty), /EVIDENCE_INCOMPLETE/u);

  const complete = evaluateDistributionEvidence(TARGET_IDS.map(fullEvidence));
  assert.equal(complete.kind, 'DistributionRelease');
  assert.equal(complete.status, 'ReadyForFinalReleaseSigner');
  assert.equal(complete.distributionEligible, true);
  assert.equal(complete.distributable, false);
  assert.equal(complete.sync.enabled, false);
  assert.equal(complete.sync.allowed, false);
  assert.equal(complete.targets.length, 4);

  const onePending = TARGET_IDS.map(fullEvidence);
  onePending[2].lifecycle.recovery.status = 'Pending';
  const degraded = evaluateDistributionEvidence(onePending);
  assert.equal(degraded.kind, 'DevelopmentRelease');
  assert.equal(degraded.distributable, false);
  assert.ok(degraded.targets[2].missing.includes('lifecycle-recovery'));
});

test('final ReleaseSigner accepts only complete canonical hash input after distribution gate', () => {
  const distribution = evaluateDistributionEvidence(TARGET_IDS.map(fullEvidence));
  const manifest = {
    schema: 'agentos-release-manifest-input/v1',
    artifact: { sha256: 'f'.repeat(64) }, preSignPayload: { sha256: 'a'.repeat(64) },
    reproducibility: { source: { digest: 'b'.repeat(64) } },
    signer: { privateKeysIncluded: false },
  };
  const accepted = assertFinalReleaseSignerInput(manifest, distribution);
  assert.equal(accepted.boundary, 'FinalReleaseSigner');
  assert.match(accepted.canonicalBytesSha256Input, /agentos-release-manifest-input/u);
  assert.throws(() => assertFinalReleaseSignerInput(manifest, evaluateDistributionEvidence([])), /EVIDENCE_INCOMPLETE/u);
  assert.throws(() => assertFinalReleaseSignerInput({ ...manifest, signer: { privateKeysIncluded: true } }, distribution), /MUST_NOT_CONTAIN_KEYS/u);
});
