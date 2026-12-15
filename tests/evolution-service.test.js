import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openSqlite } from '../src/context/sqlite.js'
import { hashText, RESOURCE_FIELDS, sha256Canonical } from '../src/evidence/canonical.ts'
import { sealEffectManifest } from '../src/evidence/effect.ts'
import { signCanonical } from '../src/context/evolution/common.ts'
import { KnownGoodRegistry, knownGoodInputFromCandidate } from '../src/context/evolution/known-good.ts'
import { createRolloutManifest, signRolloutGrant } from '../src/context/evolution/rollout.ts'
import { releaseManifestDigest, signReleaseManifest } from '../src/context/evolution/release.ts'
import { RSI_CERTIFICATION_SIGNATURE_DOMAIN, signRsiPreRegistration } from '../src/context/evolution/rsi.ts'
import { createPersistentEvolutionStore } from '../src/context/evolution-store.ts'
import { createEvolutionService } from '../src/context/evolution-service.ts'

const NOW = 1_800_000_000_000
let incarnation = 0
const clone = value => structuredClone(value)
const action = (experimentId, expectedRevision, extra = {}) => ({ experimentId, expectedRevision, ...extra })
function keys() {
  const pair = generateKeyPairSync('ed25519')
  return { publicKey: pair.publicKey.export({ format: 'jwk' }).x, privateKey: pair.privateKey.export({ format: 'jwk' }).d }
}
function limits(value = 100) { return Object.fromEntries(RESOURCE_FIELDS.map(field => [field, value])) }
function readTuple() {
  return {
    tool: 'memory.search', target_class: 'memory', target_scope: 'local_ephemeral', operation: 'read',
    data_class: 'public', purpose: 'production', reversibility: 'reversible', resource: limits(10),
    destination: { kind: 'local', canonical_uri: '', account: '', project: '', region: '' },
    external_effect: 'none', sync_reachable: false,
  }
}
function throwsCode(fn, code) {
  assert.throws(fn, error => { assert.equal(error?.code, code, error?.stack); return true })
}
function genesis() {
  return {
    artifact_digest: hashText('known-good-genesis'), known_good_digest: '', effects: [readTuple()],
    dynamic_edges: [], approved_dependency_digests: [],
  }
}
function candidateFor(registry, artifact = 'candidate-v1') {
  return sealEffectManifest({
    schema_version: 'effect/v1', artifact_digest: hashText(artifact),
    known_good_digest: registry.current().known_good_digest, effects: [readTuple()], dynamic_edges: [],
    compensation_evidence: [], dependency_digests: [], safety_boundary_changed: false, manifest_hash: '',
  })
}
function reportFor(candidate, outcome = 'success') {
  const body = {
    schema_version: 'paired-evaluation/v1', candidate_artifact_digest: candidate.artifact_digest,
    known_good_digest: candidate.known_good_digest, outcome, product_release_evidence: outcome === 'success',
    task_ids: ['synthetic-task'],
  }
  return { ...body, report_hash: sha256Canonical(body) }
}
function rolloutFor(f) {
  const manifest = createRolloutManifest({
    candidate: f.candidate, baseline: f.registry.current(),
    verification: { now: new Date(NOW), logs: [], trusted_verifiers: [], trusted_chain_heads: [] },
    scope: { traffic_percent: 1, device_ids: [], isolated_write_path: '' }, resource_ceiling: limits(),
    deadline: NOW + 100_000, min_observation_ms: 10, min_samples: 1, required_evidence: ['synthetic-evidence'],
    slo: { min_quality: 0.5, max_p95_latency_ms: 100, error_budget_limit: 1 }, now: NOW,
  })
  const grant = signRolloutGrant({
    grant_id: 'grant:service', rollout_manifest_hash: manifest.manifest_hash, issued_at: NOW,
    not_after: NOW + 100_000, nonce: 'nonce:service', revocation_sequence: 1, signer_id: 'rollout-control',
  }, f.rolloutControl)
  return { manifest, grant }
}
function proofFor(f) {
  f.registry.promote(knownGoodInputFromCandidate(f.candidate, f.registry.current()), f.registry.revision)
  const body = {
    schema_version: 'rollout-proof/v1', status: 'promoted', manifest_hash: f.rollout.manifest.manifest_hash,
    candidate_artifact_digest: f.candidate.artifact_digest, previous_known_good_digest: f.rollout.manifest.known_good_digest,
    promoted_known_good: f.registry.current(), started_at: NOW, observed_at: NOW + 20,
    observation: {
      sample_count: 1, evidence: { 'synthetic-evidence': 'Pass' }, unauthorized_effect_attempts: 0,
      unknown_dynamic_effects: 0, effects_reconciled: true, quality: 1, p95_latency_ms: 1,
      error_budget_consumed: 0, rollback_drill: { succeeded: true, known_good_digest: f.rollout.manifest.known_good_digest },
    },
    revocation: { sequence: 1, fresh: true, candidate_revoked: false }, stateful_switch: null, grant_outbox_ids: [],
  }
  return { ...body, proof_hash: sha256Canonical(body) }
}
function releaseFor(f) {
  return signReleaseManifest({
    schema_version: 'release/v1', channel: 'LocalRelease',
    target: { channel: 'local', device_id: 'device:test', device_generation: 1, os: 'macos', arch: 'arm64' },
    candidate_artifact_digest: f.candidate.artifact_digest,
    platform_targets: [{ os: 'macos', arch: 'arm64', final_artifact_digest: f.candidate.artifact_digest }],
    source_digest: hashText('source'), build_digest: hashText('build'), policy_version: 'policy-v1',
    evaluator_identity: 'evaluator:test', evaluation_report_hash: hashText('release-evaluation'),
    known_good_digest: f.registry.current().known_good_digest,
    rollback_known_good_digest: f.rollout.manifest.known_good_digest,
    migration_compatibility: 'compatible-v1', security_epoch: 1, signer_id: 'release-control', release_counter: 1,
    issued_at: NOW, not_after: NOW + 100_000, applicable_dimensions: ['quality'],
  }, f.releaseControl)
}
function rsiFor(f, outcome = 'failure') {
  const anchor = hashText('public-anchor')
  const pairs = [0, 1, 2].map(index => ({
    pair_id: 'pair-' + index, parent: 'RSI-G' + index, child: 'RSI-G' + (index + 1),
    dataset_manifest_hash: hashText('dataset-' + index), retained_task_family_hash: hashText('retained-' + index),
    anchor_set_hash: anchor, seeds: [index + 1], repeats: 1, minimum_effect: 0.1, confidence_level: 0.95,
    multiple_comparison: 'holm', futility_bound: 0,
    max_budget: { token_count: 10, compute_ms: 10, wall_clock_ms: 10, cost_micros: 10, human_review_count: 1 },
  }))
  const registration = signRsiPreRegistration({ protocol_id: 'rsi-protocol', version: 1, anchor_set_hash: anchor, pairs, signer_id: 'rsi-control' }, NOW, f.rsiControl)
  const body = {
    schema_version: 'rsi-certification/v1', registration_hash: registration.registration_hash,
    certifier_id: 'rsi-certifier', certified_at: NOW, outcome,
    claim: outcome === 'success' ? 'limited-rsi-certified' : 'not-certified', continuation_allowed: outcome === 'success',
    pair_outcomes: pairs.map(pair => ({ pair_id: pair.pair_id, outcome, effect_size: 0, confidence_interval_lower: -0.1, budget_exceeded: false, futility_stopped: false })),
    product_release: { quality_passed: true, release_allowed: true, rsi_claim_allowed: outcome === 'success', disclosure: 'Synthetic independent RSI evidence.' },
  }
  const certification_hash = sha256Canonical(body), signed = { ...body, certification_hash }
  return { registration, certification: { ...signed, signature: signCanonical(RSI_CERTIFICATION_SIGNATURE_DOMAIN, signed, f.certifier) } }
}
function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-evolution-service-'))
  const db = openSqlite(path.join(dir, 'evolution.db'))
  const control = keys(), rolloutControl = keys(), releaseControl = keys(), rsiControl = keys(), certifier = keys()
  const clock = { value: NOW }
  const signer = { signerId: 'known-good-control', privateKey: control, publicKey: control.publicKey }
  const registry = new KnownGoodRegistry(genesis(), signer)
  const candidate = candidateFor(registry)
  const f = { db, control, rolloutControl, releaseControl, rsiControl, certifier, signer, registry, candidate, clock }
  f.rollout = rolloutFor(f)
  let active = null
  f.makeService = (extra = {}) => {
    const store = createPersistentEvolutionStore({
      database: db, knownGoodPublicKey: control.publicKey,
      rolloutSigners: { 'rollout-control': rolloutControl.publicKey },
      releaseSigners: { 'release-control': releaseControl.publicKey },
      rsiRegistrationSigners: { 'rsi-control': rsiControl.publicKey },
      rsiCertifiers: { 'rsi-certifier': certifier.publicKey },
      now: () => clock.value, incarnationId: 'incarnation:evolution-service-' + (++incarnation),
    })
    active = createEvolutionService({
      store, signer, now: () => clock.value,
      rolloutSigners: { 'rollout-control': rolloutControl.publicKey }, revocationSequence: () => 1,
      ...extra,
    })
    return active
  }
  f.restart = () => f.makeService()
  t.after(async () => {
    await active?.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return f
}
async function toReady(f) {
  const service = f.makeService()
  const draft = service.createCandidate({
    experimentId: 'experiment:service', candidateId: 'candidate:service', manifest: f.candidate,
    parentArtifactDigest: f.registry.history()[0].artifact_digest, knownGood: genesis(), storeId: 'store:service',
  })
  assert.equal(draft.state, 'draft')
  service.startComparison(action(draft.experiment_id, draft.revision))
  const ready = service.completeComparison(action(draft.experiment_id, 2, { report: reportFor(f.candidate) }))
  assert.equal(ready.state, 'ready')
  return { service, ready }
}
async function toPromoted(f) {
  const { service, ready } = await toReady(f)
  const canary = service.startRollout(action(ready.experiment_id, ready.revision, {
    ...f.rollout, verification: { now: new Date(NOW), logs: [], trusted_verifiers: [], trusted_chain_heads: [] },
  }))
  f.clock.value = NOW + 20
  const proof = proofFor(f)
  const promoted = service.promote(action(canary.experiment_id, canary.revision, { knownGoodExpectedRevision: 1, proof }))
  return { service, promoted, proof }
}

test('完整生命周期、pause/resume 真实持久化、重启恢复与 decision history', async t => {
  const f = fixture(t)
  const { service, ready } = await toReady(f)
  let canary = service.enterCanary(action(ready.experiment_id, ready.revision, {
    ...f.rollout, verification: { now: new Date(NOW), logs: [], trusted_verifiers: [], trusted_chain_heads: [] },
  }))
  const paused = service.pause(action(canary.experiment_id, canary.revision))
  assert.equal(paused.state, 'paused')
  assert.equal(paused.revision, 5)
  await service.close()
  let restored = f.restart()
  assert.equal(restored.getSnapshot().experiments[0].state, 'paused')
  canary = restored.resume(action(paused.experiment_id, paused.revision))
  assert.equal(canary.state, 'canary')
  assert.equal(canary.revision, 6)
  f.clock.value = NOW + 20
  const proof = proofFor(f)
  const promoted = restored.promote(action(canary.experiment_id, canary.revision, { knownGoodExpectedRevision: 1, proof }))
  assert.equal(promoted.state, 'promoted')
  assert.equal(restored.getSnapshot().known_good.history.at(-1).reason, 'promotion')
  const release = serviceRecordRelease(restored, promoted, releaseFor(f))
  assert.equal(release.release.manifest_digest, releaseManifestDigest(releaseFor(f)))
  const rolledBack = restored.rollback(action(promoted.experiment_id, release.revision, { knownGoodExpectedRevision: 2 }))
  assert.equal(rolledBack.state, 'rolledBack')
  assert.equal(restored.getSnapshot().known_good.history.at(-1).reason, 'rollback')
  await restored.close()
  restored = f.restart()
  const state = restored.getSnapshot()
  assert.equal(state.experiments[0].state, 'rolledBack')
  assert.equal(state.rollouts[0].proof.proof_hash, proof.proof_hash)
  assert.deepEqual(state.decisions.map(item => item.action), [
    'create-candidate', 'start-comparison', 'complete-comparison', 'start-rollout',
    'pause-rollout', 'resume-rollout', 'promote', 'record-release', 'rollback',
  ])
  assert.equal(restored.listDecisions(promoted.experiment_id).length, 9)
  assert.equal(restored.listExperiments()[0].state, 'rolledBack')
})
function serviceRecordRelease(service, promoted, manifest) {
  return service.recordRelease(action(promoted.experiment_id, promoted.revision, { manifest }))
}

test('缺 rollout/promotion 证据、错误状态和 stale expectedRevision 均不落状态', async t => {
  const f = fixture(t)
  const { service, ready } = await toReady(f)
  throwsCode(() => service.pause(action(ready.experiment_id, ready.revision)), 'INVALID_STATE_TRANSITION')
  throwsCode(() => service.startComparison(action(ready.experiment_id, ready.revision)), 'INVALID_STATE_TRANSITION')
  throwsCode(() => service.startRollout(action(ready.experiment_id, ready.revision, {
    grant: f.rollout.grant, verification: { now: new Date(NOW), logs: [], trusted_verifiers: [], trusted_chain_heads: [] },
  })), 'ROLLOUT_EVIDENCE_REQUIRED')
  throwsCode(() => service.enterCanary(action(ready.experiment_id, 1, {
    ...f.rollout, verification: { now: new Date(NOW), logs: [], trusted_verifiers: [], trusted_chain_heads: [] },
  })), 'REVISION_CONFLICT')
  assert.equal(service.getSnapshot().revision, 3)
  const canary = service.enterCanary(action(ready.experiment_id, ready.revision, {
    ...f.rollout, verification: { now: new Date(NOW), logs: [], trusted_verifiers: [], trusted_chain_heads: [] },
  }))
  throwsCode(() => service.promote(action(canary.experiment_id, canary.revision, { knownGoodExpectedRevision: 1 })), 'ROLLOUT_PROOF_REQUIRED')
  f.clock.value = NOW + 20
  const proof = proofFor(f)
  const insufficient = clone(proof)
  insufficient.observation.sample_count = 0
  insufficient.proof_hash = sha256Canonical(Object.fromEntries(Object.entries(insufficient).filter(([key]) => key !== 'proof_hash')))
  throwsCode(() => service.promote(action(canary.experiment_id, canary.revision, { knownGoodExpectedRevision: 1, proof: insufficient })), 'ROLLOUT_SAMPLE_SIZE_INSUFFICIENT')
  const forged = clone(proof)
  forged.promoted_known_good.artifact_digest = hashText('forged-artifact')
  throwsCode(() => service.promote(action(canary.experiment_id, canary.revision, { knownGoodExpectedRevision: 1, proof: forged })), 'ROLLOUT_PROOF_HASH_MISMATCH')
  assert.equal(service.getSnapshot().experiments[0].state, 'canary')
  assert.equal(service.getSnapshot().known_good.revision, 1)
})

test('rollback 拒绝外部撤销的 Known-Good，成功回滚保留签名链', async t => {
  const f = fixture(t)
  let { service, promoted } = await toPromoted(f)
  await service.close()
  service = f.makeService({ isDigestRevoked: digest => digest === f.rollout.manifest.known_good_digest })
  throwsCode(() => service.rollback(action(promoted.experiment_id, promoted.revision, { knownGoodExpectedRevision: 2 })), 'ROLLBACK_POINT_REVOKED')
  assert.equal(service.getSnapshot().experiments[0].state, 'promoted')
  await service.close()
  service = f.makeService()
  const rolledBack = service.rollback(action(promoted.experiment_id, promoted.revision, {
    knownGoodExpectedRevision: 2, targetDigest: f.rollout.manifest.known_good_digest,
  }))
  assert.equal(rolledBack.known_good_digest, service.getSnapshot().known_good.current_digest)
  assert.equal(service.getSnapshot().known_good.history.at(-1).reason, 'rollback')
  assert.equal(service.getSnapshot().known_good.history.at(-1).artifact_digest, f.registry.history()[0].artifact_digest)
})

test('RSI failure 与产品发布证据分离，release 和 RSI 历史均可重启恢复', async t => {
  const f = fixture(t)
  let { service, promoted } = await toPromoted(f)
  const rsi = rsiFor(f, 'failure')
  service.recordRsiRegistration({ registration: rsi.registration })
  service.recordRsiCertification({ certification: rsi.certification })
  assert.equal(service.getSnapshot().rsi.certifications[0].product_release.rsi_claim_allowed, false)
  const release = releaseFor(f)
  const recorded = service.recordRelease(action(promoted.experiment_id, promoted.revision, { manifest: release }))
  assert.equal(recorded.state, 'promoted')
  assert.equal(recorded.release.manifest_digest, releaseManifestDigest(release))
  await service.close()
  service = f.restart()
  assert.equal(service.getSnapshot().rsi.certifications[0].outcome, 'failure')
  assert.equal(service.getSnapshot().releases[0].manifest.signature, release.signature)
  assert.deepEqual(service.getSnapshot().decisions.slice(-3).map(item => item.action), [
    'record-rsi-registration', 'record-rsi-certification', 'record-release',
  ])
})

test('writer 仅由 ownsWriter 关闭，close 幂等且关闭后拒绝操作', async t => {
  const f = fixture(t)
  const inner = createPersistentEvolutionStore({
    database: f.db, knownGoodPublicKey: f.control.publicKey,
    now: () => f.clock.value, incarnationId: 'incarnation:writer-owner-' + (++incarnation),
  })
  let closes = 0
  const writer = {
    database: f.db,
    dispatchSync: command => inner.writer.dispatchSync(command),
    close: () => { closes += 1 },
  }
  const store = createPersistentEvolutionStore({ writer, knownGoodPublicKey: f.control.publicKey, now: () => f.clock.value })
  const service = createEvolutionService({ store, writer, signer: f.signer, ownsWriter: false })
  await service.close()
  await service.close()
  assert.equal(closes, 0)
  throwsCode(() => service.getSnapshot(), 'EVOLUTION_SERVICE_CLOSED')
  const owned = createEvolutionService({ store, writer, signer: f.signer, ownsWriter: true })
  await owned.close()
  assert.equal(closes, 1)
  await inner.close()
})
