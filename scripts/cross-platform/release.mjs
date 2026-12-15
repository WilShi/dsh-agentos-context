import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { getTarget, hostTargetId, TARGET_IDS } from './matrix.mjs';
import { canonicalJson, readJson, writeJson, fileSha256, hashDirectory } from './common.mjs';

export function createLocalRelease({ device_id, device_generation, target, host = hostTargetId() }) {
  const definition = getTarget(target);
  if (target !== host) throw new Error('LOCAL_RELEASE_REQUIRES_NATIVE_TARGET: ' + target + ' on ' + host);
  if (typeof device_id !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/u.test(device_id)) throw new Error('LOCAL_DEVICE_ID_REQUIRED');
  if (!Number.isSafeInteger(device_generation) || device_generation < 1) throw new Error('LOCAL_DEVICE_GENERATION_REQUIRED');
  return {
    schema: 'agentos-local-release/v1', kind: 'LocalRelease',
    device_id, device_generation, os: definition.os, arch: definition.arch, target,
    sync: { enabled: false, allowed: false, reason: 'LocalRelease is device-bound; use an explicitly authorized DistributionRelease for transfer.' },
  };
}
export function assertLocalSyncForbidden(localRelease, operation = 'sync') {
  if (localRelease?.kind !== 'LocalRelease' || localRelease.sync?.enabled !== false || localRelease.sync?.allowed !== false) throw new Error('LOCAL_RELEASE_BINDING_INVALID');
  throw new Error('LOCAL_RELEASE_SYNC_FORBIDDEN: ' + operation + ' for ' + localRelease.device_id + '@' + localRelease.device_generation);
}
export function assertLocalBinding(localRelease, binding) {
  const expected = ['device_id', 'device_generation', 'os', 'arch'];
  for (const key of expected) if (localRelease?.[key] !== binding?.[key]) throw new Error('LOCAL_RELEASE_BINDING_MISMATCH: ' + key);
  if (localRelease.sync?.enabled !== false || localRelease.sync?.allowed !== false) throw new Error('LOCAL_RELEASE_SYNC_POLICY_INVALID');
  return true;
}

const passed = value => value?.status === 'Passed';
export function evaluateDistributionEvidence(records, options = {}) {
  const byTarget = new Map(records.map(record => [record.target, record]));
  const checks = TARGET_IDS.map(target => {
    const record = byTarget.get(target);
    const missing = [];
    if (!record) missing.push('evidence-file');
    else {
      if (record.schema !== 'agentos-cross-platform-evidence/v1') missing.push('evidence-schema');
      if (record.releaseKind !== 'DistributionRelease') missing.push('DistributionRelease-intent');
      if (!passed(record)) missing.push('build');
      if (record.host !== target || record.execution !== 'native') missing.push('matching-native-host');
      if (!/^[a-f0-9]{64}$/u.test(record.artifact?.sha256 ?? '') || !/^[a-f0-9]{64}$/u.test(record.preSignPayload?.sha256 ?? '')) missing.push('payload-and-final-hashes');
      if (record.validation?.ok !== true) missing.push('artifact-validation');
      if (!passed(record.nativeExecution) || !passed(record.electronExecution)) missing.push('native-and-electron-execution');
      if (record.application?.kind !== 'electron-app' || record.application?.applicationBundle !== true) missing.push('real-application-bundle');
      if (record.provenance?.copiedFromAnotherTarget !== false || record.provenance?.outputDirectory !== target) missing.push('isolated-provenance');
      if (!passed(record.vendor) || !record.vendor.steps?.length || record.vendor.steps.some(step => step.status !== 'Passed')) missing.push('vendor-sign-notarize-staple');
      for (const phase of ['install', 'upgrade', 'recovery']) if (!passed(record.lifecycle?.[phase])) missing.push('lifecycle-' + phase);
      if (record.finalArtifactReverified !== true) missing.push('final-artifact-reverification');
      if (options.requireArtifactVerification === true && record.artifactVerification?.ok !== true) missing.push('artifact-file-verification');
    }
    return { target, status: missing.length ? 'Pending' : 'Passed', missing, artifactSha256: record?.artifact?.sha256 ?? null, artifactVerification: record?.artifactVerification ?? null };
  });
  const ready = checks.every(check => check.status === 'Passed');
  const evidenceDigest = options.evidenceDigest ?? createHash('sha256').update(canonicalJson(records)).digest('hex')
  return {
    evidenceDigest,
    schema: ready ? 'agentos-distribution-release/v1' : 'agentos-development-release/v1',
    kind: ready ? 'DistributionRelease' : 'DevelopmentRelease',
    status: ready ? 'ReadyForFinalReleaseSigner' : 'DevelopmentOnly',
    distributionEligible: ready,
    distributable: false, developmentPackage: !ready,
    finalReleaseSigner: ready ? 'Required' : 'Blocked',
    targets: checks,
    sync: { enabled: false, allowed: false, reason: 'A final signed DistributionRelease is required before transfer.' },
  };
}
export function assertDistributionReady(release) {
  if (!/^[a-f0-9]{64}$/u.test(release?.evidenceDigest ?? '')) throw new Error('RELEASE_DECISION_STALE')
  if (release?.kind !== 'DistributionRelease' || release.status !== 'ReadyForFinalReleaseSigner' || !release.targets.every(target => target.status === 'Passed')) throw new Error('DISTRIBUTION_EVIDENCE_INCOMPLETE');
  return release;
}
export function assertFinalReleaseSignerInput(manifestInput, distributionRelease) {
  assertDistributionReady(distributionRelease);
  if (manifestInput?.schema !== 'agentos-release-manifest-input/v1') throw new Error('RELEASE_MANIFEST_SCHEMA_INVALID');
  if (manifestInput.signer?.privateKeysIncluded !== false) throw new Error('RELEASE_MANIFEST_MUST_NOT_CONTAIN_KEYS');
  if (!/^[a-f0-9]{64}$/u.test(manifestInput.artifact?.sha256 ?? '') || !/^[a-f0-9]{64}$/u.test(manifestInput.preSignPayload?.sha256 ?? '') || !/^[a-f0-9]{64}$/u.test(manifestInput.reproducibility?.source?.digest ?? '')) throw new Error('RELEASE_MANIFEST_HASH_INPUT_INCOMPLETE');
  return { accepted: true, boundary: 'FinalReleaseSigner', canonicalBytesSha256Input: canonicalJson(manifestInput) };
}

export async function loadEvidenceDirectory(directory) {
  const records = [];
  for (const target of TARGET_IDS) {
    try { records.push(await readJson(path.join(directory, target, 'evidence.json'))); }
    catch { records.push({ target, status: 'Pending', reason: 'evidence.json missing or unreadable' }); }
  }
  return records;
}
async function verifyEvidenceArtifacts(records, directory) {
  return Promise.all(records.map(async record => {
    const missing = []
    const root = path.resolve(directory, record?.target ?? '')
    const artifactPath = path.resolve(root, record?.artifact?.path ?? '')
    const relative = path.relative(root, artifactPath)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) missing.push('artifact-path')
    try { if (!missing.length && await fileSha256(artifactPath) !== record.artifact?.sha256) missing.push('artifact-hash') } catch { missing.push('artifact-file') }
    try { const payload = await hashDirectory(path.join(root, 'payload')); if (payload.digest !== record.preSignPayload?.sha256) missing.push('payload-hash') } catch { missing.push('payload-directory') }
    return { ...record, artifactVerification: { ok: missing.length === 0, missing } }
  }))
}

export async function assertFinalReleaseSignerFiles(manifestInput, distributionRelease, { artifactPath, payloadRoot } = {}) {
  assertFinalReleaseSignerInput(manifestInput, distributionRelease)
  if (typeof artifactPath !== 'string' || typeof payloadRoot !== 'string') throw new Error('RELEASE_ARTIFACT_PATH_REQUIRED')
  if (await fileSha256(artifactPath) !== manifestInput.artifact.sha256) throw new Error('RELEASE_ARTIFACT_HASH_MISMATCH')
  if ((await hashDirectory(payloadRoot)).digest !== manifestInput.preSignPayload.sha256) throw new Error('RELEASE_PAYLOAD_HASH_MISMATCH')
  return { accepted: true, boundary: 'FinalReleaseSigner', artifactReverified: true }
}

function decisionFile(directory, name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/u.test(name)) throw new Error('RELEASE_DECISION_PATH_INVALID')
  return path.join(directory, name)
}

export async function assertReleaseDecisionFresh(directory, { decisionFileName = 'release-decision.json' } = {}) {
  const decision = await readJson(decisionFile(directory, decisionFileName))
  const records = await loadEvidenceDirectory(directory)
  const verified = await verifyEvidenceArtifacts(records, directory)
  const expected = evaluateDistributionEvidence(verified, { requireArtifactVerification: true })
  if (decision.evidenceDigest !== expected.evidenceDigest || decision.kind !== expected.kind || decision.status !== expected.status || decision.distributable !== false || decision.distributionEligible !== expected.distributionEligible) throw new Error('RELEASE_DECISION_STALE')
  return expected
}

export async function writeReleaseDecision(directory, records, { decisionFileName = 'release-decision.json' } = {}) {
  const verified = await verifyEvidenceArtifacts(records, directory)
  const release = evaluateDistributionEvidence(verified, { requireArtifactVerification: true })
  const target = decisionFile(directory, decisionFileName), temporary = target + '.tmp-' + process.pid + '-' + randomUUID()
  try {
    await writeJson(temporary, release)
    await fs.rename(temporary, target)
  } finally { await fs.rm(temporary, { force: true }) }
  return release
}
