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

const NOW = 1_800_000_000_000
let incarnation = 0
const clone = value => structuredClone(value)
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
function decision(action) { return { action, actor: 'test-controller', reason: action, at: NOW, details: { synthetic: true } } }
function save(store, state, action, commandId = 'command:' + action) {
  return store.save(state, { expectedRevision: state.revision, commandId, decision: decision(action) })
}
function transition(state, to, changes = {}) {
  const next = clone(state), experiment = next.experiments[0]
  experiment.state = to
  experiment.candidate.state = to
  experiment.revision += 1
  experiment.updated_at = NOW + experiment.revision
  Object.assign(experiment, changes)
  experiment.known_good_digest = next.known_good.current_digest
  return next
}
function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-evolution-store-'))
  const db = openSqlite(path.join(dir, 'evolution.db'))
  const control = keys(), rolloutControl = keys(), releaseControl = keys(), rsiControl = keys(), certifier = keys()
  const stores = []
  const registry = new KnownGoodRegistry({
    artifact_digest: hashText('known-good-genesis'), known_good_digest: '', effects: [readTuple()],
    dynamic_edges: [], approved_dependency_digests: [],
  }, { signerId: 'known-good-control', privateKey: control, publicKey: control.publicKey })
  const candidate = sealEffectManifest({
    schema_version: 'effect/v1', artifact_digest: hashText('candidate-v1'),
    known_good_digest: registry.current().known_good_digest, effects: [readTuple()], dynamic_edges: [],
    compensation_evidence: [], dependency_digests: [], safety_boundary_changed: false, manifest_hash: '',
  })
  const experiment = {
    experiment_id: 'experiment:persistent',
    candidate: { candidate_id: 'candidate:persistent', manifest: candidate, parent_artifact_digest: registry.current().artifact_digest, created_at: NOW, state: 'draft' },
    state: 'draft', revision: 1, evaluation: null, rollout_manifest_hash: null, rollout_proof: null,
    release: null, failure_reason: null, known_good_digest: registry.current().known_good_digest, updated_at: NOW,
  }
  const makeStore = () => {
    const store = createPersistentEvolutionStore({
      database: db, knownGoodPublicKey: control.publicKey,
      rolloutSigners: { 'rollout-control': rolloutControl.publicKey },
      releaseSigners: { 'release-control': releaseControl.publicKey },
      rsiRegistrationSigners: { 'rsi-control': rsiControl.publicKey },
      rsiCertifiers: { 'rsi-certifier': certifier.publicKey },
      now: () => NOW, incarnationId: 'incarnation:evolution-test-' + (++incarnation),
    })
    stores.push(store)
    return store
  }
  t.after(async () => {
    for (const store of stores.reverse()) await store.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const knownGood = () => ({ revision: registry.revision, current_digest: registry.current().known_good_digest, history: registry.history() })
  return {
    db, registry, candidate, control, rolloutControl, releaseControl, rsiControl, certifier, makeStore, knownGood,
    createInput: () => ({ store_id: 'store:test', experiments: [clone(experiment)], known_good: knownGood() }),
  }
}
function reportFor(candidate) {
  const body = {
    schema_version: 'paired-evaluation/v1', candidate_artifact_digest: candidate.artifact_digest,
    known_good_digest: candidate.known_good_digest, outcome: 'success', product_release_evidence: true,
    task_ids: ['synthetic-task'],
  }
  return { ...body, report_hash: sha256Canonical(body) }
}
function rolloutFor(f) {
  const manifest = createRolloutManifest({
    candidate: f.registry && f.createInput ? f.createInput().experiments[0].candidate.manifest : null,
    baseline: f.registry.history()[0],
    verification: { now: new Date(NOW), logs: [], trusted_verifiers: [], trusted_chain_heads: [] },
    scope: { traffic_percent: 1, device_ids: [], isolated_write_path: '' }, resource_ceiling: limits(),
    deadline: NOW + 100_000, min_observation_ms: 0, min_samples: 1, required_evidence: ['synthetic-evidence'],
    slo: { min_quality: 0.5, max_p95_latency_ms: 100, error_budget_limit: 1 }, now: NOW,
  })
  const grant = signRolloutGrant({
    grant_id: 'grant:persistent', rollout_manifest_hash: manifest.manifest_hash, issued_at: NOW,
    not_after: NOW + 100_000, nonce: 'nonce:persistent', revocation_sequence: 1, signer_id: 'rollout-control',
  }, f.rolloutControl)
  return { manifest, grant }
}
function proofFor(f, candidate, manifest) {
  const body = {
    schema_version: 'rollout-proof/v1', status: 'promoted', manifest_hash: manifest.manifest_hash,
    candidate_artifact_digest: candidate.artifact_digest, previous_known_good_digest: f.registry.history()[0].known_good_digest,
    promoted_known_good: f.registry.current(), started_at: NOW, observed_at: NOW + 10,
    observation: {
      sample_count: 1, evidence: { 'synthetic-evidence': 'Pass' }, unauthorized_effect_attempts: 0,
      unknown_dynamic_effects: 0, effects_reconciled: true, quality: 1, p95_latency_ms: 1,
      error_budget_consumed: 0, rollback_drill: { succeeded: true, known_good_digest: f.registry.history()[0].known_good_digest },
    },
    revocation: { sequence: 1, fresh: true, candidate_revoked: false }, stateful_switch: null, grant_outbox_ids: [],
  }
  return { ...body, proof_hash: sha256Canonical(body) }
}
function releaseFor(f, candidate) {
  const manifest = signReleaseManifest({
    schema_version: 'release/v1', channel: 'LocalRelease',
    target: { channel: 'local', device_id: 'device:test', device_generation: 1, os: 'macos', arch: 'arm64' },
    candidate_artifact_digest: candidate.artifact_digest,
    platform_targets: [{ os: 'macos', arch: 'arm64', final_artifact_digest: candidate.artifact_digest }],
    source_digest: hashText('source'), build_digest: hashText('build'), policy_version: 'policy-v1',
    evaluator_identity: 'evaluator:test', evaluation_report_hash: hashText('release-evaluation'),
    known_good_digest: f.registry.current().known_good_digest, rollback_known_good_digest: f.registry.history()[0].known_good_digest,
    migration_compatibility: 'compatible-v1', security_epoch: 1, signer_id: 'release-control', release_counter: 1,
    issued_at: NOW, not_after: NOW + 100_000, applicable_dimensions: ['quality'],
  }, f.releaseControl)
  return { experiment_id: 'experiment:persistent', manifest, evaluation: null, recorded_at: NOW }
}
function rsiFor(f) {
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
    certifier_id: 'rsi-certifier', certified_at: NOW, outcome: 'success', claim: 'limited-rsi-certified', continuation_allowed: true,
    pair_outcomes: pairs.map(pair => ({ pair_id: pair.pair_id, outcome: 'success', effect_size: 1, confidence_interval_lower: 0.5, budget_exceeded: false, futility_stopped: false })),
    product_release: { quality_passed: true, release_allowed: true, rsi_claim_allowed: true, disclosure: 'Synthetic independent restricted RSI evidence.' },
  }
  const certification_hash = sha256Canonical(body), signed = { ...body, certification_hash }
  return { registration, certification: { ...signed, signature: signCanonical(RSI_CERTIFICATION_SIGNATURE_DOMAIN, signed, f.certifier) } }
}

test('restart restores comparing→ready→canary→promoted→release→rollback and decision audit', async t => {
  const f = fixture(t), candidate = f.createInput().experiments[0].candidate.manifest
  let store = f.makeStore()
  let state = store.create(f.createInput(), { commandId: 'command:create', decision: decision('create') })
  assert.equal(store.list()[0].state, 'draft')
  state = save(store, transition(state, 'comparing'), 'start-comparison')
  state = save(store, transition(state, 'ready', { evaluation: reportFor(candidate) }), 'complete-comparison')
  const rollout = rolloutFor(f)
  let next = transition(state, 'canary', { rollout_manifest_hash: rollout.manifest.manifest_hash })
  next.rollouts.push({ experiment_id: 'experiment:persistent', ...rollout, proof: null })
  state = save(store, next, 'enter-canary')
  await store.close(); store = f.makeStore()
  assert.equal(store.load().experiments[0].state, 'canary')
  f.registry.promote(knownGoodInputFromCandidate(candidate, f.registry.history()[0]), f.registry.revision)
  const proof = proofFor(f, candidate, rollout.manifest)
  next = transition(state, 'promoted', { rollout_proof: proof })
  next.known_good = f.knownGood()
  next.experiments[0].known_good_digest = next.known_good.current_digest
  next.rollouts[0].proof = proof
  state = save(store, next, 'promote')
  await store.close(); store = f.makeStore()
  assert.equal(store.load().rollouts[0].proof.proof_hash, proof.proof_hash)
  const release = releaseFor(f, candidate)
  next = transition(state, 'promoted', { release: { channel: 'LocalRelease', counter: 1, manifest_digest: releaseManifestDigest(release.manifest) } })
  next.releases.push(release)
  state = save(store, next, 'record-release')
  f.registry.rollback(f.registry.revision)
  next = transition(state, 'rolledBack')
  next.known_good = f.knownGood()
  next.experiments[0].known_good_digest = next.known_good.current_digest
  state = save(store, next, 'rollback')
  await store.close(); store = f.makeStore()
  const restored = store.load()
  assert.equal(restored.experiments[0].state, 'rolledBack')
  assert.equal(restored.known_good.history.at(-1).reason, 'rollback')
  assert.equal(restored.experiments[0].release.manifest_digest, releaseManifestDigest(release.manifest))
  assert.deepEqual(restored.decisions.map(item => item.action), ['create', 'start-comparison', 'complete-comparison', 'enter-canary', 'promote', 'record-release', 'rollback'])
  assert.equal(store.decisionHistory('experiment:persistent').length, 7)
  assert.equal(store.audit().length, 7)
  assert.equal(f.db.all("SELECT * FROM ctx_writer_outbox WHERE kind='evolution.snapshot.save'").length, 7)
})

test('revision conflicts, command replay and crash rollback do not duplicate state or outbox', async t => {
  const f = fixture(t)
  let store = f.makeStore()
  const input = f.createInput(), createOptions = { commandId: 'command:stable-create', decision: decision('create') }
  const created = store.create(input, createOptions)
  await store.close(); store = f.makeStore()
  assert.deepEqual(store.create(input, createOptions), created)
  const comparingInput = transition(created, 'comparing')
  const saveOptions = { expectedRevision: 1, commandId: 'command:stable-save', decision: decision('start-comparison') }
  const comparing = store.save(comparingInput, saveOptions)
  await store.close(); store = f.makeStore()
  assert.deepEqual(store.save(comparingInput, saveOptions), comparing)
  const stale = transition(comparing, 'ready', { evaluation: reportFor(f.createInput().experiments[0].candidate.manifest) })
  throwsCode(() => store.save(stale, { expectedRevision: 1, commandId: 'command:stale', decision: decision('stale') }), 'REVISION_CONFLICT')
  throwsCode(() => save(store, transition(comparing, 'canary'), 'invalid-transition'), 'INVALID_STATE_TRANSITION')
  assert.equal(store.load().revision, 2)
  assert.equal(f.db.all('SELECT * FROM ctx_evolution_revisions').length, 2)
  assert.equal(f.db.all("SELECT * FROM ctx_writer_outbox WHERE kind='evolution.snapshot.save'").length, 2)
  const ready = transition(comparing, 'ready', { evaluation: reportFor(f.createInput().experiments[0].candidate.manifest) })
  f.db.exec("CREATE TRIGGER fail_evolution_audit BEFORE INSERT ON ctx_evolution_audit BEGIN SELECT RAISE(ABORT,'simulated crash'); END;")
  throwsCode(() => save(store, ready, 'crash-save'), 'STORE_FAILURE')
  assert.equal(store.load().revision, 2)
  assert.equal(f.db.all('SELECT * FROM ctx_evolution_revisions').length, 2)
  f.db.exec('DROP TRIGGER fail_evolution_audit')
  const committed = save(store, ready, 'crash-save')
  await store.close(); store = f.makeStore()
  assert.deepEqual(store.load(), committed)
  assert.equal(f.db.all('SELECT * FROM ctx_evolution_revisions').length, 3)
  assert.equal(f.db.all("SELECT * FROM ctx_writer_outbox WHERE kind='evolution.snapshot.save'").length, 3)
})

test('RSI registration and certification restart recovery is verified and append-only', async t => {
  const f = fixture(t)
  let store = f.makeStore()
  let state = store.create(f.createInput(), { commandId: 'command:create', decision: decision('create') })
  const { registration, certification } = rsiFor(f)
  let next = clone(state); next.rsi.registrations.push(registration)
  state = save(store, next, 'rsi-register')
  throwsCode(() => { const duplicate = clone(state); duplicate.rsi.registrations.push(registration); save(store, duplicate, 'rsi-duplicate') }, 'RSI_REGISTRATION_REPLAY')
  next = clone(state); next.rsi.certifications.push(certification)
  state = save(store, next, 'rsi-certify')
  await store.close(); store = f.makeStore()
  assert.deepEqual(store.load().rsi, { registrations: [registration], certifications: [certification] })
  assert.equal(f.db.all('SELECT * FROM ctx_evolution_rsi_registrations').length, 1)
  throwsCode(() => f.db.run('DELETE FROM ctx_evolution_rsi_registrations WHERE protocol_id=?', 'rsi-protocol'), 'STORE_FAILURE')
  assert.equal(store.load().revision, 3)
})

test('load rejects malformed JSON, hash corruption and Known-Good signature corruption', t => {
  const f = fixture(t), store = f.makeStore()
  const state = store.create(f.createInput(), { commandId: 'command:create', decision: decision('create') })
  const original = f.db.get('SELECT * FROM ctx_evolution_current WHERE singleton=1')
  f.db.run('UPDATE ctx_evolution_current SET state_json=? WHERE singleton=1', '{')
  throwsCode(() => store.load(), 'EVOLUTION_RECORD_CORRUPT')
  f.db.run('UPDATE ctx_evolution_current SET state_json=?,state_hash=?,previous_hash=? WHERE singleton=1', original.state_json, original.state_hash, original.previous_hash)
  f.db.run('UPDATE ctx_evolution_current SET state_hash=? WHERE singleton=1', hashText('wrong-current-hash'))
  throwsCode(() => store.load(), 'EVOLUTION_STATE_HASH_MISMATCH')
  const tampered = clone(state)
  const originalSignature = tampered.known_good.history[0].signature
  tampered.known_good.history[0].signature = originalSignature.slice(0, -2) + (originalSignature.endsWith('AA') ? 'BB' : 'AA')
  const json = JSON.stringify(tampered), digest = sha256Canonical(tampered)
  f.db.run('UPDATE ctx_evolution_current SET state_json=?,state_hash=? WHERE singleton=1', json, digest)
  f.db.exec('DROP TRIGGER ctx_evolution_revisions_no_update; DROP TRIGGER ctx_evolution_audit_no_update')
  f.db.run('UPDATE ctx_evolution_revisions SET state_json=?,state_hash=? WHERE revision=1', json, digest)
  f.db.run('UPDATE ctx_evolution_audit SET state_hash=? WHERE revision=1', digest)
  throwsCode(() => store.load(), 'KNOWN_GOOD_SIGNATURE_INVALID')
})
