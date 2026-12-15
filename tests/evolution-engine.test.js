import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import {
  buildCapabilityDeltaItems,
  computeWriteClass,
  sealCapabilityDeltaGrant,
  sealEffectManifest,
  tupleHash,
} from '../src/evidence/effect.ts'
import { hashText, RESOURCE_FIELDS, sha256Canonical } from '../src/evidence/canonical.ts'
import { KnownGoodRegistry } from '../src/context/evolution/known-good.ts'
import { EffectGate, GrantNonceLedger, authorizeActualEffects } from '../src/context/evolution/effects.ts'
import { EvolutionExperiment } from '../src/context/evolution/experiment.ts'
import {
  EvaluationLedger,
  runPairedEvaluation,
  sealEvaluationDataset,
  sealEvaluationGrant,
  retainedTaskFamilyHash,
  anchorSetHash,
} from '../src/context/evolution/evaluation.ts'
import {
  RolloutController,
  createRolloutManifest,
  signRolloutGrant,
} from '../src/context/evolution/rollout.ts'
import {
  ReleaseController,
  ReleaseRevocationLedger,
  releaseManifestDigest,
  signReleaseEvaluationReport,
  signReleaseManifest,
  signReleaseRevocationFeed,
  verifyReleaseManifest,
  verifyPlatformEvidence,
  verifyReleaseRevocationFeed,
} from '../src/context/evolution/release.ts'
import {
  AppendOnlyRsiRegistry,
  RsiCertifier,
  signRsiPreRegistration,
  verifyRsiCertification,
  verifyRsiPreRegistration,
} from '../src/context/evolution/rsi.ts'

const NOW = 1_800_000_000_000
let candidateCounter = 0

function keys() {
  const pair = generateKeyPairSync('ed25519')
  return {
    publicKey: pair.publicKey.export({ format: 'jwk' }).x,
    privateKey: pair.privateKey.export({ format: 'jwk' }).d,
  }
}

function limits(value = 100) {
  return Object.fromEntries(RESOURCE_FIELDS.map(field => [field, value]))
}

function readTuple(overrides = {}) {
  return {
    tool: 'memory.search',
    target_class: 'memory',
    target_scope: 'local_ephemeral',
    operation: 'read',
    data_class: 'synthetic_content' in overrides ? overrides.synthetic_content : 'public',
    purpose: 'production',
    reversibility: 'reversible',
    resource: limits(10),
    destination: { kind: 'local', canonical_uri: '', account: '', project: '', region: '' },
    external_effect: 'none',
    sync_reachable: false,
    ...overrides,
  }
}

function verification(now = NOW) {
  return { now: new Date(now), logs: [], trusted_verifiers: [], trusted_chain_heads: [] }
}

function throwsCode(fn, code) {
  assert.throws(fn, error => {
    assert.equal(error?.code, code, error?.stack)
    return true
  })
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, error => {
    assert.equal(error?.code, code, error?.stack)
    return true
  })
}

function makeRegistry(tuple = readTuple()) {
  const control = keys()
  const registry = new KnownGoodRegistry({
    artifact_digest: hashText('synthetic-known-good'),
    known_good_digest: '',
    effects: [tuple],
    dynamic_edges: [],
    approved_dependency_digests: [],
  }, { signerId: 'known-good-control', privateKey: control, publicKey: control.publicKey })
  return { registry, control }
}

function makeCandidate(registry, overrides = {}) {
  candidateCounter += 1
  return sealEffectManifest({
    schema_version: 'effect/v1',
    artifact_digest: hashText('synthetic-candidate-' + candidateCounter),
    known_good_digest: registry.current().known_good_digest,
    effects: [readTuple()],
    dynamic_edges: [],
    compensation_evidence: [],
    dependency_digests: [],
    safety_boundary_changed: false,
    manifest_hash: '',
    ...overrides,
  })
}

function makeDataset(familyCount = 1) {
  const families = Array.from({ length: familyCount }, (_, familyIndex) => ({
    family_id: 'synthetic-family-' + (familyIndex + 1),
    boundary: 'synthetic',
    tasks: Array.from({ length: 3 }, (_, taskIndex) => ({
      task_id: 'family-' + (familyIndex + 1) + '-task-' + (taskIndex + 1),
      payload: { synthetic: true, family: familyIndex + 1, task: taskIndex + 1 },
    })),
  }))
  return sealEvaluationDataset({
    dataset_id: 'synthetic-evolution-dataset',
    version: 1,
    retained_task_families: families,
    anchor_set: {
      anchor_id: 'synthetic-public-anchors',
      boundary: 'synthetic',
      tasks: [
        { task_id: 'anchor-1', payload: { synthetic: true, anchor: 1 } },
        { task_id: 'anchor-2', payload: { synthetic: true, anchor: 2 } },
      ],
    },
  })
}

function issueGrant(ledger, input) {
  const grant = sealEvaluationGrant({
    grant_id: input.grant_id,
    dataset_manifest_hash: input.dataset.dataset_manifest_hash,
    retained_task_family_hash: retainedTaskFamilyHash(input.dataset.manifest.retained_task_families.find(f => f.family_id === input.family_id)),
    boundary: 'synthetic',
    hidden_excluded: true,
    endpoint: { kind: 'local', uri: '' },
    model: input.model ?? 'synthetic-evaluator-v1',
    retention: 'none',
    budget: input.budget ?? { call_count: 5, token_count: 100, cost_micros: 100, wall_clock_ms: 100 },
    not_after: input.not_after ?? NOW + 100_000,
    nonce: input.grant_id + '-nonce',
  })
  ledger.issue(grant)
  return grant
}

async function makeReport(input) {
  const dataset = input.dataset ?? makeDataset()
  const familyId = input.family_id ?? dataset.manifest.retained_task_families[0].family_id
  const ledger = input.ledger ?? new EvaluationLedger()
  const grants = {}
  for (const arm of ['parent', 'candidate', 'rsi_g0']) {
    const grant = issueGrant(ledger, {
      grant_id: (input.grant_prefix ?? 'evaluation') + '-' + arm,
      dataset,
      family_id: familyId,
      budget: input.budget,
      not_after: input.not_after,
    })
    grants[arm] = { grant_id: grant.grant_id, endpoint: grant.endpoint, model: grant.model, retention: grant.retention }
  }
  let evaluatorCalls = 0
  const report = await runPairedEvaluation({
    dataset,
    family_id: familyId,
    expected_dataset_hash: input.expected_dataset_hash,
    expected_retained_hash: input.expected_retained_hash,
    expected_anchor_hash: input.expected_anchor_hash,
    parent_generation: input.parent_generation ?? 'parent-v1',
    candidate_generation: input.candidate_generation ?? 'candidate-v1',
    candidate_artifact_digest: input.candidate.artifact_digest,
    known_good_digest: input.known_good_digest,
    evaluator: ({ arm }) => {
      evaluatorCalls += 1
      const score = arm === 'candidate' ? (input.candidateScore ?? 0.8) : 0.5
      return { score, usage: { token_count: 1, cost_micros: 1, wall_clock_ms: 1 } }
    },
    ledger,
    grants,
    reserve: () => ({ token_count: 1, cost_micros: 1, wall_clock_ms: 1 }),
    now: () => input.now ?? NOW,
    minimum_effect: input.minimum_effect ?? 0.1,
    futility_bound: input.futility_bound ?? 0.05,
  })
  return { report, ledger, dataset, evaluatorCalls: () => evaluatorCalls }
}

function rolloutManifestFor(input) {
  return createRolloutManifest({
    candidate: input.candidate,
    baseline: input.registry.current(),
    verification: verification(input.clock.value),
    scope: input.scope ?? { traffic_percent: 10, device_ids: [], isolated_write_path: '' },
    resource_ceiling: limits(100),
    capability_grant: input.capabilityGrant,
    deadline: input.clock.value + 100_000,
    min_observation_ms: 100,
    min_samples: 10,
    required_evidence: ['quality', 'security'],
    slo: { min_quality: 0.8, max_p95_latency_ms: 100, error_budget_limit: 5 },
    now: input.clock.value,
  })
}

function observationFor(registry, overrides = {}) {
  return {
    sample_count: 20,
    evidence: { quality: 'Pass', security: 'Pass' },
    unauthorized_effect_attempts: 0,
    unknown_dynamic_effects: 0,
    effects_reconciled: true,
    quality: 0.95,
    p95_latency_ms: 50,
    error_budget_consumed: 1,
    rollback_drill: { succeeded: true, known_good_digest: registry.history()[0].known_good_digest },
    ...overrides,
  }
}

async function promotedFixture(options = {}) {
  const clock = { value: NOW }
  const { registry, control } = makeRegistry(options.tuple ?? readTuple())
  const candidate = makeCandidate(registry, { effects: [options.tuple ?? readTuple()] })
  const experiment = new EvolutionExperiment({
    experiment_id: 'experiment:synthetic',
    candidate_id: 'candidate:synthetic',
    manifest: candidate,
    parent_artifact_digest: registry.current().artifact_digest,
    registry,
    now: () => clock.value,
  })
  const { report } = await makeReport({ candidate, known_good_digest: registry.current().known_good_digest })
  experiment.startComparison(1)
  experiment.completeComparison(2, report)
  assert.equal(experiment.state, 'ready')
  const releaseKeys = keys()
  const revocations = new ReleaseRevocationLedger({ signers: { 'release-signer': releaseKeys.publicKey } })
  revocations.append(signReleaseRevocationFeed({
    sequence: 1,
    previous_digest: '',
    issued_at: clock.value,
    not_after: clock.value + 100_000,
    revoked_digests: [],
    signer_id: 'release-signer',
  }, releaseKeys), clock.value)
  const rolloutKeys = keys()
  const ledger = new GrantNonceLedger()
  const rollout = new RolloutController({
    effectGate: new EffectGate({ approvedHumanGrantIds: options.approvedHumanGrantIds ?? [] }),
    ledger,
    signers: { 'rollout-control': rolloutKeys.publicKey },
    now: () => clock.value,
    revocationSequence: () => revocations.highWater,
    revocationStatus: digest => revocations.status(digest, clock.value),
    isDigestRevoked: digest => revocations.isRevoked(digest),
    stateful: options.stateful,
  })
  const rolloutManifest = rolloutManifestFor({ candidate, registry, clock, scope: options.scope, capabilityGrant: options.capabilityGrant })
  const rolloutGrant = signRolloutGrant({
    grant_id: 'rollout-grant-synthetic',
    rollout_manifest_hash: rolloutManifest.manifest_hash,
    issued_at: clock.value,
    not_after: clock.value + 100_000,
    nonce: 'rollout-grant-nonce',
    revocation_sequence: 1,
    signer_id: 'rollout-control',
  }, rolloutKeys)
  rollout.start(experiment, { expectedRevision: 3, manifest: rolloutManifest, grant: rolloutGrant, capabilityGrant: options.capabilityGrant, verification: verification(clock.value) })
  if (options.pauseResume) {
    rollout.pause(experiment, 4)
    assert.equal(experiment.state, 'paused')
    rollout.resume(experiment, 5)
  }
  const expectedRevision = options.pauseResume ? 6 : 4
  clock.value += 100
  if (options.stateful) rollout.prepareStatefulSwitch(experiment, expectedRevision)
  const proof = rollout.promote(experiment, {
    expectedRevision,
    knownGoodExpectedRevision: 1,
    observation: observationFor(registry),
    knownGoodPublicKey: control.publicKey,
  })
  assert.equal(experiment.state, 'promoted')
  return { clock, registry, control, candidate, experiment, rollout, rolloutManifest, rolloutGrant, ledger, revocations, releaseKeys, proof }
}

function localReleaseFixture(f) {
  const evaluatorKeys = keys()
  const preSign = hashText('synthetic-pre-sign-local')
  const source = hashText('synthetic-source')
  const build = hashText('synthetic-build')
  const evaluation = signReleaseEvaluationReport({
    evaluator_identity: 'independent-evaluator',
    candidate_artifact_digest: f.candidate.artifact_digest,
    source_digest: source,
    build_digest: build,
    platform_pre_sign_digests: { 'macos/arm64': preSign },
    dimensions: { quality: 'Pass', safety: 'Pass', privacy: 'Pass', performance: 'Pass', cost: 'Pass' },
  }, evaluatorKeys)
  const unsigned = {
    schema_version: 'release/v1',
    channel: 'LocalRelease',
    target: { channel: 'local', device_id: 'device-1', device_generation: 3, os: 'macos', arch: 'arm64' },
    candidate_artifact_digest: f.candidate.artifact_digest,
    platform_targets: [{ os: 'macos', arch: 'arm64', final_artifact_digest: f.candidate.artifact_digest }],
    source_digest: source,
    build_digest: build,
    policy_version: 'policy-synthetic-1',
    evaluator_identity: 'independent-evaluator',
    evaluation_report_hash: sha256Canonical(evaluation),
    known_good_digest: f.registry.current().known_good_digest,
    rollback_known_good_digest: f.proof.previous_known_good_digest,
    migration_compatibility: 'N/N-1',
    security_epoch: 1,
    signer_id: 'release-signer',
    release_counter: 1,
    issued_at: f.clock.value,
    not_after: f.clock.value + 50_000,
    applicable_dimensions: ['quality', 'safety'],
  }
  const manifest = signReleaseManifest(unsigned, f.releaseKeys)
  const evidence = [{
    os: 'macos', arch: 'arm64', pre_sign_artifact_digest: preSign,
    final_artifact_digest: f.candidate.artifact_digest,
    vendor_signature_digest: hashText('synthetic-vendor-signature'),
    notarization_digest: hashText('synthetic-notarization'),
    staple_digest: hashText('synthetic-staple'),
    finalization_steps: ['pre-sign-evaluated', 'vendor-signed', 'notarized', 'stapled', 'final-digest'],
    install_upgrade_passed: true,
  }]
  const controller = new ReleaseController({
    releaseSigners: { 'release-signer': f.releaseKeys.publicKey },
    evaluators: { 'independent-evaluator': evaluatorKeys.publicKey },
    knownGoodPublicKey: f.control.publicKey,
    revocations: f.revocations,
    now: () => f.clock.value,
  })
  return { manifest, evaluation, evidence, controller, evaluatorKeys }
}

function distributionReleaseFixture(f) {
  const evaluatorKeys = keys()
  const platforms = [
    { os: 'macos', arch: 'arm64' },
    { os: 'macos', arch: 'x64' },
    { os: 'windows', arch: 'x64' },
    { os: 'windows', arch: 'arm64' },
  ]
  const preSign = Object.fromEntries(platforms.map(p => [p.os + '/' + p.arch, hashText('pre-' + p.os + '-' + p.arch)]))
  const evaluation = signReleaseEvaluationReport({
    evaluator_identity: 'independent-evaluator',
    candidate_artifact_digest: f.candidate.artifact_digest,
    source_digest: hashText('synthetic-source'),
    build_digest: hashText('synthetic-build'),
    platform_pre_sign_digests: preSign,
    dimensions: { quality: 'Pass', safety: 'Pass', privacy: 'Pass', performance: 'Pass', cost: 'Pass' },
  }, evaluatorKeys)
  const targets = platforms.map((p, index) => ({
    ...p,
    final_artifact_digest: index === 0 ? f.candidate.artifact_digest : hashText('final-' + p.os + '-' + p.arch),
  }))
  const manifest = signReleaseManifest({
    schema_version: 'release/v1',
    channel: 'DistributionRelease',
    target: { channel: 'distribution', device_id: '', device_generation: 0, os: '', arch: '' },
    candidate_artifact_digest: f.candidate.artifact_digest,
    platform_targets: targets,
    source_digest: hashText('synthetic-source'),
    build_digest: hashText('synthetic-build'),
    policy_version: 'policy-synthetic-1',
    evaluator_identity: 'independent-evaluator',
    evaluation_report_hash: sha256Canonical(evaluation),
    known_good_digest: f.registry.current().known_good_digest,
    rollback_known_good_digest: f.proof.previous_known_good_digest,
    migration_compatibility: 'N/N-1',
    security_epoch: 1,
    signer_id: 'release-signer',
    release_counter: 2,
    issued_at: f.clock.value,
    not_after: f.clock.value + 50_000,
    applicable_dimensions: ['quality', 'safety', 'privacy', 'performance', 'cost'],
  }, f.releaseKeys)
  const evidence = targets.map(target => ({
    os: target.os,
    arch: target.arch,
    pre_sign_artifact_digest: preSign[target.os + '/' + target.arch],
    final_artifact_digest: target.final_artifact_digest,
    vendor_signature_digest: hashText('vendor-' + target.os + '-' + target.arch),
    notarization_digest: target.os === 'macos' ? hashText('notary-' + target.arch) : '',
    staple_digest: target.os === 'macos' ? hashText('staple-' + target.arch) : '',
    finalization_steps: target.os === 'macos'
      ? ['pre-sign-evaluated', 'vendor-signed', 'notarized', 'stapled', 'final-digest']
      : ['pre-sign-evaluated', 'vendor-signed', 'final-digest'],
    install_upgrade_passed: true,
  }))
  const controller = new ReleaseController({
    releaseSigners: { 'release-signer': f.releaseKeys.publicKey },
    evaluators: { 'independent-evaluator': evaluatorKeys.publicKey },
    knownGoodPublicKey: f.control.publicKey,
    revocations: f.revocations,
    now: () => f.clock.value,
  })
  return { manifest, evaluation, evidence, controller }
}

function resealReport(report, changes = {}) {
  const clone = structuredClone(report)
  delete clone.report_hash
  Object.assign(clone, changes)
  clone.report_hash = sha256Canonical(Object.fromEntries(Object.entries(clone).filter(([key]) => key !== 'report_hash')))
  return clone
}

test('完整流程：draft→comparing→ready→canary→paused→promoted→LocalRelease→rolledBack', async () => {
  const f = await promotedFixture({ pauseResume: true })
  assert.equal(f.experiment.revision, 7)
  assert.equal(f.proof.status, 'promoted')
  assert.equal(f.registry.current().generation, 2)
  assert.equal(f.experiment.snapshot().release, null, 'canary/promoted never means Released')
  const release = localReleaseFixture(f)
  const device = { device_id: 'device-1', device_generation: 3, os: 'macos', arch: 'arm64' }
  const activation = release.controller.activateLocal({
    manifest: release.manifest,
    evaluation: release.evaluation,
    platformEvidence: release.evidence,
    rolloutProof: f.proof,
    registry: f.registry,
    device,
    actualLoadedArtifactDigest: f.candidate.artifact_digest,
  })
  assert.equal(activation.sync_allowed, false)
  throwsCode(() => release.controller.encodeSyncEnvelope({ manifest: release.manifest, activation, rolloutProof: f.proof }), 'LOCAL_RELEASE_SYNC_FORBIDDEN')
  f.experiment.recordRelease(7, { channel: 'LocalRelease', counter: 1, manifest_digest: releaseManifestDigest(release.manifest) })
  f.rollout.rollback(f.experiment, { expectedRevision: 8, knownGoodExpectedRevision: 2 })
  assert.equal(f.experiment.state, 'rolledBack')
  assert.equal(f.registry.current().generation, 3)
  assert.equal(f.registry.current().artifact_digest, hashText('synthetic-known-good'))
  throwsCode(() => f.experiment.pause(9), 'INVALID_STATE_TRANSITION')
})

test('revision/expectedRevision 并发控制与效果越权、资源上限、动态边和精确人工差集', () => {
  const { registry } = makeRegistry()
  const candidate = makeCandidate(registry, { effects: [readTuple({ operation: 'update', target_scope: 'local_authoritative' })] })
  const experiment = new EvolutionExperiment({ experiment_id: 'revision', candidate_id: 'revision', manifest: candidate, parent_artifact_digest: registry.current().artifact_digest, registry, now: () => NOW })
  throwsCode(() => experiment.startComparison(0), 'REVISION_CONFLICT')
  experiment.startComparison(1)
  throwsCode(() => experiment.startComparison(2), 'INVALID_STATE_TRANSITION')
  const rollout = rolloutManifestFor({ candidate, registry, clock: { value: NOW }, scope: { traffic_percent: 5, device_ids: ['device-1'], isolated_write_path: '/synthetic-isolated' } })
  const gate = new EffectGate({ approvedHumanGrantIds: ['human-1'] })
  const baseInput = { candidate, baseline: registry.baseline(), resourceCeiling: limits(100), verification: verification(), rolloutManifestHash: rollout.manifest_hash, now: new Date(NOW), revocationSequence: 1 }
  assert.equal(gate.inspect(baseInput).disposition, 'human_required')
  const grant = sealCapabilityDeltaGrant({
    schema_version: 'effect/v1',
    base_known_good_digest: registry.current().known_good_digest,
    candidate_artifact_digest: candidate.artifact_digest,
    items: buildCapabilityDeltaItems(candidate, registry.baseline()),
    write_class: computeWriteClass(candidate, verification()),
    human_grant_id: 'human-1',
    rollout_manifest_hash: rollout.manifest_hash,
    not_after: new Date(NOW + 10_000).toISOString(),
    nonce: 'capability-nonce',
    revocation_sequence: 1,
    delta_hash: '',
  })
  assert.equal(gate.authorize({ ...baseInput, capabilityGrant: grant }).disposition, 'approved_delta')
  throwsCode(() => gate.authorize({ ...baseInput, capabilityGrant: grant, resourceCeiling: limits(1) }), 'EFFECT_NOT_AUTHORIZED')
  throwsCode(() => gate.authorize({ ...baseInput, capabilityGrant: { ...grant, human_grant_id: 'agent-self-approval' } }), 'EFFECT_NOT_AUTHORIZED')
  const actual = makeCandidate(registry, { artifact_digest: candidate.artifact_digest, effects: [readTuple({ operation: 'delete', target_scope: 'local_authoritative' })] })
  throwsCode(() => authorizeActualEffects({ actual, candidateArtifactDigest: candidate.artifact_digest, baseline: registry.baseline(), capabilityGrant: grant, maximumWriteClass: 'SINGLE_DEVICE_WRITE', resourceCeiling: limits(100), verification: verification() }), 'UNAUTHORIZED_EFFECT_ATTEMPT')
  const edge = { from_node: 'candidate', to_node: '', kind: 'eval', resolution: 'unresolved', effect_tuple_hash: '', evidence_hash: hashText('unknown-edge') }
  const unknown = makeCandidate(registry, { dynamic_edges: [edge] })
  assert.equal(computeWriteClass(unknown, verification()), 'FORBIDDEN_AUTO')
  assert.equal(gate.inspect({ ...baseInput, candidate: unknown }).disposition, 'forbidden')
  const resolved = { ...edge, to_node: 'plugin', resolution: 'resolved', effect_tuple_hash: tupleHash(readTuple()) }
  const dynamic = makeCandidate(registry, { dynamic_edges: [resolved] })
  assert.equal(gate.inspect({ ...baseInput, candidate: dynamic }).disposition, 'human_required')
  throwsCode(() => rolloutManifestFor({ candidate: unknown, registry, clock: { value: NOW } }), 'FORBIDDEN_AUTO_ROLLOUT')
})

test('EvaluationGrant 原子预算、过期/重放、未知结果对账和隐藏集本地边界', async () => {
  const dataset = makeDataset()
  const family = dataset.manifest.retained_task_families[0]
  const ledger = new EvaluationLedger()
  const expired = issueGrant(ledger, { grant_id: 'expired', dataset, family_id: family.family_id, not_after: NOW })
  const request = {
    grant_id: expired.grant_id,
    call_id: 'call-1',
    dataset_manifest_hash: dataset.dataset_manifest_hash,
    retained_task_family_hash: retainedTaskFamilyHash(family),
    boundary: 'synthetic',
    endpoint: expired.endpoint,
    model: expired.model,
    retention: expired.retention,
    reserve: { token_count: 1, cost_micros: 1, wall_clock_ms: 1 },
    now: NOW,
  }
  throwsCode(() => ledger.consume(request), 'GRANT_EXPIRED')
  assert.equal(ledger.remaining(expired.grant_id).call_count, 5)
  const valid = issueGrant(ledger, { grant_id: 'valid', dataset, family_id: family.family_id, not_after: NOW + 1000 })
  const validRequest = { ...request, grant_id: valid.grant_id, endpoint: valid.endpoint, model: valid.model, retention: valid.retention }
  ledger.consume(validRequest)
  assert.equal(ledger.remaining(valid.grant_id).call_count, 4)
  throwsCode(() => ledger.consume(validRequest), 'EVALUATION_CALL_REPLAY')
  assert.equal(ledger.remaining(valid.grant_id).call_count, 4)
  ledger.reconcile({ grant_id: valid.grant_id, call_id: validRequest.call_id, status: 'unknown' })
  assert.equal(ledger.remaining(valid.grant_id).token_count, 99, 'unknown external outcome never refunds budget')
  assert.equal(ledger.outbox().length, 1)
  throwsCode(() => sealEvaluationGrant({
    grant_id: 'hidden-saas', dataset_manifest_hash: dataset.dataset_manifest_hash,
    retained_task_family_hash: retainedTaskFamilyHash(family), boundary: 'hidden', hidden_excluded: false,
    endpoint: { kind: 'saas', uri: 'https://synthetic.invalid/eval' }, model: 'hidden-model', retention: 'zero-retention',
    budget: { call_count: 1, token_count: 1, cost_micros: 1, wall_clock_ms: 1 }, not_after: NOW + 1000, nonce: 'hidden-saas',
  }), 'HIDDEN_SET_EGRESS_FORBIDDEN')
  const { registry } = makeRegistry()
  const candidate = makeCandidate(registry)
  await rejectsCode(makeReport({ candidate, known_good_digest: registry.current().known_good_digest, budget: { call_count: 4, token_count: 100, cost_micros: 100, wall_clock_ms: 100 } }), 'EVALUATION_BUDGET_EXHAUSTED')
})

test('数据集、配对、锚定哈希错误在任何评测副作用前拒绝', async () => {
  const { registry } = makeRegistry()
  const candidate = makeCandidate(registry)
  const dataset = makeDataset()
  const family = dataset.manifest.retained_task_families[0]
  await rejectsCode(makeReport({ candidate, known_good_digest: registry.current().known_good_digest, dataset, expected_retained_hash: hashText('wrong-retained') }), 'RETAINED_FAMILY_HASH_MISMATCH')
  await rejectsCode(makeReport({ candidate, known_good_digest: registry.current().known_good_digest, dataset, expected_anchor_hash: hashText('wrong-anchor') }), 'ANCHOR_SET_HASH_MISMATCH')
  const tampered = structuredClone(dataset)
  tampered.manifest.retained_task_families[0].tasks[0].payload = { synthetic: true, changed: true }
  await rejectsCode(makeReport({ candidate, known_good_digest: registry.current().known_good_digest, dataset: tampered }), 'DATASET_HASH_MISMATCH')
  assert.equal(family.tasks.length, 3)
})

test('READ_ONLY/SINGLE_DEVICE_WRITE/STATEFUL_WRITE 灰度边界与全部晋升门禁', async () => {
  const { registry } = makeRegistry()
  const readCandidate = makeCandidate(registry)
  throwsCode(() => rolloutManifestFor({ candidate: readCandidate, registry, clock: { value: NOW }, scope: { traffic_percent: 10, device_ids: [], isolated_write_path: '/forbidden' } }), 'READ_ONLY_WRITE_SCOPE')
  const writeCandidate = makeCandidate(registry, { effects: [readTuple({ operation: 'update', target_scope: 'local_authoritative' })] })
  throwsCode(() => rolloutManifestFor({ candidate: writeCandidate, registry, clock: { value: NOW }, scope: { traffic_percent: 10, device_ids: ['one', 'two'], isolated_write_path: '/isolated' } }), 'SINGLE_DEVICE_SCOPE_REQUIRED')
  const statefulTuple = readTuple({ sync_reachable: true, target_scope: 'shared_replica' })
  const calls = []
  const stateful = {
    freezeReplica: () => { calls.push('freeze'); return { frozen_replica_digest: hashText('frozen') } },
    replayIncrements: () => { calls.push('replay'); return { replayed_increment_digest: hashText('replay') } },
    atomicSwitch: () => { calls.push('switch'); return { switch_receipt_digest: hashText('switch'), compensation_log_hash: hashText('compensation') } },
    rollback: () => { calls.push('rollback') },
  }
  const clock = { value: NOW }
  const base = makeRegistry(statefulTuple)
  const candidate = makeCandidate(base.registry, { effects: [statefulTuple] })
  const experiment = new EvolutionExperiment({ experiment_id: 'stateful', candidate_id: 'stateful', manifest: candidate, parent_artifact_digest: base.registry.current().artifact_digest, registry: base.registry, now: () => clock.value })
  const { report } = await makeReport({ candidate, known_good_digest: base.registry.current().known_good_digest })
  experiment.startComparison(1)
  experiment.completeComparison(2, report)
  const releaseKeys = keys()
  const revocations = new ReleaseRevocationLedger({ signers: { release: releaseKeys.publicKey } })
  revocations.append(signReleaseRevocationFeed({ sequence: 1, previous_digest: '', issued_at: NOW, not_after: NOW + 10000, revoked_digests: [], signer_id: 'release' }, releaseKeys), NOW)
  const rolloutKeys = keys()
  const rollout = new RolloutController({
    effectGate: new EffectGate({ approvedHumanGrantIds: [] }), ledger: new GrantNonceLedger(), signers: { rollout: rolloutKeys.publicKey },
    now: () => clock.value, revocationSequence: () => revocations.highWater,
    revocationStatus: digest => revocations.status(digest, clock.value), stateful,
  })
  const manifest = rolloutManifestFor({ candidate, registry: base.registry, clock, scope: { traffic_percent: 5, device_ids: ['device-1'], isolated_write_path: '/frozen' } })
  const grant = signRolloutGrant({ grant_id: 'stateful-grant', rollout_manifest_hash: manifest.manifest_hash, issued_at: NOW, not_after: NOW + 10000, nonce: 'stateful-nonce', revocation_sequence: 1, signer_id: 'rollout' }, rolloutKeys)
  rollout.start(experiment, { expectedRevision: 3, manifest, grant, verification: verification() })
  clock.value += 100
  throwsCode(() => rollout.promote(experiment, { expectedRevision: 4, knownGoodExpectedRevision: 1, observation: observationFor(base.registry), knownGoodPublicKey: base.control.publicKey }), 'STATEFUL_SWITCH_REQUIRED')
  rollout.prepareStatefulSwitch(experiment, 4)
  assert.deepEqual(calls, ['freeze', 'replay', 'switch'])
  throwsCode(() => rollout.promote(experiment, { expectedRevision: 4, knownGoodExpectedRevision: 1, observation: observationFor(base.registry, { error_budget_consumed: 6 }), knownGoodPublicKey: base.control.publicKey }), 'ERROR_BUDGET_EXHAUSTED')
  rollout.promote(experiment, { expectedRevision: 4, knownGoodExpectedRevision: 1, observation: observationFor(base.registry), knownGoodPublicKey: base.control.publicKey })
  rollout.rollback(experiment, { expectedRevision: 5, knownGoodExpectedRevision: 2 })
  assert.deepEqual(calls, ['freeze', 'replay', 'switch', 'rollback'])
})

test('ReleaseManifest 验签、设备/世代错配、四平台证据和 SyncEnvelope 分离', async () => {
  const f = await promotedFixture()
  const local = localReleaseFixture(f)
  const common = { manifest: local.manifest, evaluation: local.evaluation, platformEvidence: local.evidence, rolloutProof: f.proof, registry: f.registry, actualLoadedArtifactDigest: f.candidate.artifact_digest }
  throwsCode(() => local.controller.activateLocal({ ...common, device: { device_id: 'device-2', device_generation: 3, os: 'macos', arch: 'arm64' } }), 'DEVICE_ID_MISMATCH')
  throwsCode(() => local.controller.activateLocal({ ...common, device: { device_id: 'device-1', device_generation: 4, os: 'macos', arch: 'arm64' } }), 'DEVICE_GENERATION_MISMATCH')
  throwsCode(() => local.controller.activateLocal({ ...common, device: { device_id: 'device-1', device_generation: 3, os: 'windows', arch: 'arm64' } }), 'PLATFORM_TARGET_MISMATCH')
  const tampered = { ...local.manifest, policy_version: 'attacker-policy' }
  throwsCode(() => verifyReleaseManifest(tampered, { signers: { 'release-signer': f.releaseKeys.publicKey }, now: NOW + 100 }), 'RELEASE_SIGNATURE_INVALID')
  const distribution = distributionReleaseFixture(f)
  const activation = distribution.controller.activateDistribution({
    manifest: distribution.manifest, evaluation: distribution.evaluation, platformEvidence: distribution.evidence,
    localRolloutProof: f.proof, registry: f.registry,
    device: { device_id: 'device-2', device_generation: 1, os: 'macos', arch: 'arm64' },
    actualLoadedArtifactDigest: f.candidate.artifact_digest,
  })
  assert.equal(activation.sync_allowed, true)
  const envelope = distribution.controller.encodeSyncEnvelope({ manifest: distribution.manifest, activation, rolloutProof: f.proof })
  assert.equal(envelope.format, 'SyncEnvelope')
  throwsCode(() => verifyPlatformEvidence(distribution.manifest, distribution.evaluation, distribution.evidence.slice(1)), 'PLATFORM_EVIDENCE_MISSING')
  const { signature: distributionSignature, ...distributionBody } = distribution.manifest
  const missingPlatforms = signReleaseManifest({ ...distributionBody, platform_targets: distribution.manifest.platform_targets.slice(0, 1) }, f.releaseKeys)
  throwsCode(() => verifyReleaseManifest(missingPlatforms, { signers: { 'release-signer': f.releaseKeys.publicKey }, now: f.clock.value }), 'FOUR_PLATFORM_EVIDENCE_REQUIRED')
})

test('ReleaseRevocationFeed 单调序号、前序摘要、有效期和高水位拒绝回退', async () => {
  const signer = keys()
  const ledger = new ReleaseRevocationLedger({ signers: { release: signer.publicKey } })
  const first = signReleaseRevocationFeed({ sequence: 1, previous_digest: '', issued_at: NOW, not_after: NOW + 1000, revoked_digests: [], signer_id: 'release' }, signer)
  ledger.append(first, NOW)
  throwsCode(() => ledger.append(first, NOW), 'REVOCATION_SEQUENCE_REPLAY')
  const broken = signReleaseRevocationFeed({ sequence: 2, previous_digest: hashText('wrong-parent'), issued_at: NOW, not_after: NOW + 1000, revoked_digests: [], signer_id: 'release' }, signer)
  throwsCode(() => ledger.append(broken, NOW), 'REVOCATION_CHAIN_BROKEN')
  const expired = signReleaseRevocationFeed({ sequence: 2, previous_digest: first.feed_digest, issued_at: NOW, not_after: NOW + 1, revoked_digests: [], signer_id: 'release' }, signer)
  throwsCode(() => ledger.append(expired, NOW + 1), 'REVOCATION_FEED_EXPIRED')
  assert.equal(ledger.highWater, 1)
  const partialDigest = hashText('must-not-partially-commit')
  const malformed = signReleaseRevocationFeed({ sequence: 2, previous_digest: first.feed_digest, issued_at: NOW + 1, not_after: NOW + 1000, revoked_digests: [partialDigest, 'not-a-hash'], signer_id: 'release' }, signer)
  throwsCode(() => ledger.append(malformed, NOW + 1), 'SCHEMA_HASH')
  assert.equal(ledger.isRevoked(partialDigest), false)
  assert.equal(ledger.highWater, 1)
  const revokedDigest = hashText('revoked-release')
  const second = signReleaseRevocationFeed({ sequence: 2, previous_digest: first.feed_digest, issued_at: NOW + 1, not_after: NOW + 1000, revoked_digests: [revokedDigest], signer_id: 'release' }, signer)
  ledger.append(second, NOW + 1)
  assert.equal(ledger.highWater, 2)
  throwsCode(() => ledger.assertAllowed([revokedDigest], NOW + 2), 'RELEASE_REVOKED')
  throwsCode(() => ledger.append(first, NOW + 2), 'REVOCATION_SEQUENCE_REPLAY')
  assert.equal(ledger.highWater, 2)
  throwsCode(() => verifyReleaseRevocationFeed({ ...second, revoked_digests: [] }, { signers: { release: signer.publicKey }, now: NOW + 2, expectedPreviousDigest: first.feed_digest, expectedSequence: 2 }), 'REVOCATION_FEED_DIGEST_MISMATCH')
})

function preregistrationFor(dataset) {
  const signer = keys()
  const anchor = anchorSetHash(dataset.manifest.anchor_set)
  const registration = signRsiPreRegistration({
    protocol_id: 'synthetic-rsi-protocol',
    version: 1,
    anchor_set_hash: anchor,
    signer_id: 'timestamp-authority',
    pairs: dataset.manifest.retained_task_families.map((family, index) => ({
      pair_id: 'pair-' + (index + 1),
      parent: 'RSI-G' + index,
      child: 'RSI-G' + (index + 1),
      dataset_manifest_hash: dataset.dataset_manifest_hash,
      retained_task_family_hash: retainedTaskFamilyHash(family),
      anchor_set_hash: anchor,
      seeds: [100 + index],
      repeats: 1,
      minimum_effect: 0.1,
      confidence_level: 0.95,
      multiple_comparison: 'holm',
      futility_bound: 0.05,
      max_budget: { token_count: 1000, compute_ms: 1000, wall_clock_ms: 1000, cost_micros: 1000, human_review_count: 2 },
    })),
  }, NOW, signer)
  return { registration, signer }
}

async function rsiReports(dataset, lastScore = 0.8) {
  const reports = []
  for (const [index, family] of dataset.manifest.retained_task_families.entries()) {
    const candidate = { artifact_digest: hashText('rsi-candidate-' + index) }
    const { report } = await makeReport({
      dataset,
      family_id: family.family_id,
      grant_prefix: 'rsi-' + index,
      candidate,
      known_good_digest: hashText('rsi-known-good'),
      parent_generation: 'RSI-G' + index,
      candidate_generation: 'RSI-G' + (index + 1),
      candidateScore: index === 2 ? lastScore : 0.8,
      expected_dataset_hash: dataset.dataset_manifest_hash,
      expected_retained_hash: retainedTaskFamilyHash(family),
      expected_anchor_hash: anchorSetHash(dataset.manifest.anchor_set),
    })
    reports.push(report)
  }
  return reports
}

test('RSI 预注册 append-only、跨配对唯一 retained、公共 anchor 与独立成功认证', async () => {
  const dataset = makeDataset(3)
  const { registration, signer } = preregistrationFor(dataset)
  const registry = new AppendOnlyRsiRegistry({ signers: { 'timestamp-authority': signer.publicKey }, now: () => NOW })
  registry.append(registration)
  throwsCode(() => registry.append(registration), 'RSI_REGISTRATION_REPLAY')
  assert.equal(registry.entries().length, 1)
  assert.equal(registry.get(registration.protocol_id, 1, registration.registration_hash).registration_hash, registration.registration_hash)
  const reports = await rsiReports(dataset)
  const certifierKeys = keys()
  const certifier = new RsiCertifier({ registrationSigners: { 'timestamp-authority': signer.publicKey }, certifier: { id: 'independent-rsi-certifier', privateKey: certifierKeys, publicKey: certifierKeys.publicKey }, now: () => NOW + 1000 })
  const certification = certifier.certify({
    registration,
    reports,
    evaluation_started_at: [NOW, NOW, NOW],
    consumed_budgets: reports.map(() => ({ token_count: 15, compute_ms: 15, wall_clock_ms: 15, cost_micros: 15, human_review_count: 1 })),
    independent: reports.map(() => ({ replay_passed: true, contamination_check_passed: true, complete_trial_ledger: true })),
    product_quality_passed: true,
  })
  assert.equal(certification.outcome, 'success')
  assert.equal(certification.claim, 'limited-rsi-certified')
  verifyRsiCertification(certification, certifierKeys.publicKey)
  const duplicate = structuredClone(registration)
  duplicate.pairs[1].retained_task_family_hash = duplicate.pairs[0].retained_task_family_hash
  throwsCode(() => verifyRsiPreRegistration(duplicate, { signers: { 'timestamp-authority': signer.publicKey }, now: NOW }), 'RETAINED_FAMILY_REUSED')
  const wrongAnchor = structuredClone(registration)
  wrongAnchor.pairs[2].anchor_set_hash = hashText('wrong-anchor')
  throwsCode(() => verifyRsiPreRegistration(wrongAnchor, { signers: { 'timestamp-authority': signer.publicKey }, now: NOW }), 'ANCHOR_SET_HASH_MISMATCH')
  const wrongPair = resealReport(reports[0], { parent_generation: 'RSI-G2' })
  throwsCode(() => certifier.certify({
    registration, reports: [wrongPair, reports[1], reports[2]], evaluation_started_at: [NOW, NOW, NOW],
    consumed_budgets: reports.map(() => ({ token_count: 15, compute_ms: 15, wall_clock_ms: 15, cost_micros: 15, human_review_count: 1 })),
    independent: reports.map(() => ({ replay_passed: true, contamination_check_passed: true, complete_trial_ledger: true })), product_quality_passed: true,
  }), 'RSI_PAIRING_INVALID')
})

test('RSI 失败/不确定与产品发布分离，篡改失败结果不能冒充成功', async () => {
  const dataset = makeDataset(3)
  const { registration, signer } = preregistrationFor(dataset)
  const certifierKeys = keys()
  const certifier = new RsiCertifier({ registrationSigners: { 'timestamp-authority': signer.publicKey }, certifier: { id: 'independent-rsi-certifier', privateKey: certifierKeys, publicKey: certifierKeys.publicKey }, now: () => NOW + 1000 })
  const independent = dataset.manifest.retained_task_families.map(() => ({ replay_passed: true, contamination_check_passed: true, complete_trial_ledger: true }))
  const budgets = dataset.manifest.retained_task_families.map(() => ({ token_count: 15, compute_ms: 15, wall_clock_ms: 15, cost_micros: 15, human_review_count: 1 }))
  const failureReports = await rsiReports(dataset, 0.4)
  assert.equal(failureReports[2].outcome, 'failure')
  const failure = certifier.certify({ registration, reports: failureReports, evaluation_started_at: [NOW, NOW, NOW], consumed_budgets: budgets, independent, product_quality_passed: true })
  assert.equal(failure.outcome, 'failure')
  assert.equal(failure.claim, 'not-certified')
  assert.equal(failure.continuation_allowed, false)
  assert.equal(failure.product_release.release_allowed, true, 'RSI failure does not falsify otherwise qualified product evidence')
  assert.equal(failure.product_release.rsi_claim_allowed, false)
  verifyRsiCertification(failure, certifierKeys.publicKey)
  const forged = { ...failure, outcome: 'success', claim: 'limited-rsi-certified', product_release: { ...failure.product_release, rsi_claim_allowed: true } }
  throwsCode(() => verifyRsiCertification(forged, certifierKeys.publicKey), 'RSI_CERTIFICATION_HASH_MISMATCH')
  const uncertainReports = await rsiReports(dataset, 0.58)
  assert.equal(uncertainReports[2].outcome, 'uncertain')
  const uncertain = certifier.certify({ registration, reports: uncertainReports, evaluation_started_at: [NOW, NOW, NOW], consumed_budgets: budgets, independent, product_quality_passed: true })
  assert.equal(uncertain.outcome, 'uncertain')
  assert.equal(uncertain.product_release.release_allowed, true)
  assert.equal(uncertain.product_release.rsi_claim_allowed, false)
})
