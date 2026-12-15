import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { loadEvidenceDirectory, writeReleaseDecision, evaluateDistributionEvidence, assertFinalReleaseSignerFiles } from '../scripts/cross-platform/release.mjs'
import { readJson } from '../scripts/cross-platform/common.mjs'
import { rm } from 'node:fs/promises'
import { TARGET_IDS } from '../scripts/cross-platform/matrix.mjs'

const directory = path.resolve('artifacts/cross-platform'), decisionFileName = 'release-decision-artifact-test.json', decisionPath = path.join(directory, decisionFileName)
const fullEvidence = target => ({
  schema: 'agentos-cross-platform-evidence/v1', target, host: target, execution: 'native', releaseKind: 'DistributionRelease', status: 'Passed',
  artifact: { sha256: 'f'.repeat(64) }, preSignPayload: { sha256: 'a'.repeat(64) }, validation: { ok: true }, nativeExecution: { status: 'Passed' }, electronExecution: { status: 'Passed' },
  application: { kind: 'electron-app', applicationBundle: true }, provenance: { copiedFromAnotherTarget: false, outputDirectory: target }, vendor: { status: 'Passed', steps: [{ status: 'Passed' }] },
  lifecycle: { install: { status: 'Passed' }, upgrade: { status: 'Passed' }, recovery: { status: 'Passed' } }, finalArtifactReverified: true,
})

test('release decisions recompute real artifact and payload hashes and reject tampering', async () => {
  const records = await loadEvidenceDirectory(directory)
  try {
    const release = await writeReleaseDecision(directory, records, { decisionFileName })
    const arm = release.targets.find(row => row.target === 'darwin-arm64')
    assert.equal(arm.artifactVerification.ok, true)
    const tampered = records.map(record => record.target === 'darwin-arm64' ? { ...record, artifact: { ...record.artifact, sha256: '0'.repeat(64) } } : record)
    const degraded = await writeReleaseDecision(directory, tampered, { decisionFileName })
    assert.equal(degraded.targets.find(row => row.target === 'darwin-arm64').artifactVerification.ok, false)
    assert.equal(degraded.kind, 'DevelopmentRelease')
  } finally { await writeReleaseDecision(directory, records, { decisionFileName }); await rm(decisionPath, { force: true }) }
})

test('final signer input verifies actual artifact and payload files', async () => {
  const manifest = await readJson(path.join(directory, 'darwin-arm64', 'release-manifest-input.json'))
  const distribution = evaluateDistributionEvidence(TARGET_IDS.map(fullEvidence))
  assert.equal(distribution.distributionEligible, true)
  assert.equal(distribution.distributable, false)
  const artifactPath = path.join(directory, 'darwin-arm64', 'artifacts', 'agentos-context-darwin-arm64.zip'), payloadRoot = path.join(directory, 'darwin-arm64', 'payload')
  const accepted = await assertFinalReleaseSignerFiles(manifest, distribution, { artifactPath, payloadRoot })
  assert.equal(accepted.artifactReverified, true)
  await assert.rejects(assertFinalReleaseSignerFiles({ ...manifest, artifact: { ...manifest.artifact, sha256: '0'.repeat(64) } }, distribution, { artifactPath, payloadRoot }), { message: /RELEASE_ARTIFACT_HASH_MISMATCH/u })
})
