import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openSqlite } from '../src/context/sqlite.js'
import { hashText, RESOURCE_FIELDS, sha256Canonical } from '../src/evidence/canonical.ts'
import { sealEffectManifest } from '../src/evidence/effect.ts'
import { KnownGoodRegistry, knownGoodInputFromCandidate } from '../src/context/evolution/known-good.ts'
import { createRolloutManifest, signRolloutGrant } from '../src/context/evolution/rollout.ts'
import { createPersistentEvolutionStore } from '../src/context/evolution-store.ts'
import { createEvolutionService } from '../src/context/evolution-service.ts'
import { createEvolutionRuntime } from '../src/context/evolution-runtime.ts'
import { PersistentRevocationFeed } from '../src/context/revocation-feed.ts'

const NOW = 1_800_000_000_000
const clone = value => structuredClone(value)
function keys() { const pair = generateKeyPairSync('ed25519'); return { publicKey: pair.publicKey.export({ format: 'jwk' }).x, privateKey: pair.privateKey.export({ format: 'jwk' }).d } }
function tuple() { return { tool: 'memory.search', target_class: 'memory', target_scope: 'local_ephemeral', operation: 'read', data_class: 'public', purpose: 'production', reversibility: 'reversible', resource: Object.fromEntries(RESOURCE_FIELDS.map(field => [field, 10])), destination: { kind: 'local', canonical_uri: '', account: '', project: '', region: '' }, external_effect: 'none', sync_reachable: false } }
function action(experimentId, expectedRevision, extra = {}) { return { experimentId, expectedRevision, ...extra } }
function genesis() { return { artifact_digest: hashText('revocation-genesis'), known_good_digest: '', effects: [tuple()], dynamic_edges: [], approved_dependency_digests: [] } }
function candidateFor(registry) { return sealEffectManifest({ schema_version: 'effect/v1', artifact_digest: hashText('revocation-candidate'), known_good_digest: registry.current().known_good_digest, effects: [tuple()], dynamic_edges: [], compensation_evidence: [], dependency_digests: [], safety_boundary_changed: false, manifest_hash: '' }) }
function fixture(t) {
  const db = openSqlite(':memory:'), control = keys(), rolloutControl = keys(), clock = { value: NOW }, status = { value: { fresh: true, candidate_revoked: false } }, sequence = { value: 1 }
  const signer = { signerId: 'known-good-control', privateKey: control, publicKey: control.publicKey }, registry = new KnownGoodRegistry(genesis(), signer), candidate = candidateFor(registry)
  const manifest = createRolloutManifest({ candidate, baseline: registry.current(), verification: { now: new Date(NOW), logs: [], trusted_verifiers: [], trusted_chain_heads: [] }, scope: { traffic_percent: 1, device_ids: [], isolated_write_path: '' }, resource_ceiling: Object.fromEntries(RESOURCE_FIELDS.map(field => [field, 100])), deadline: NOW + 100000, min_observation_ms: 10, min_samples: 1, required_evidence: ['synthetic-evidence'], slo: { min_quality: 0.5, max_p95_latency_ms: 100, error_budget_limit: 1 }, now: NOW })
  const grant = signRolloutGrant({ grant_id: 'grant:revocation', rollout_manifest_hash: manifest.manifest_hash, issued_at: NOW, not_after: NOW + 100000, nonce: 'nonce:revocation', revocation_sequence: 1, signer_id: 'rollout-control' }, rolloutControl)
  const store = createPersistentEvolutionStore({ database: db, knownGoodPublicKey: control.publicKey, rolloutSigners: { 'rollout-control': rolloutControl.publicKey }, now: () => clock.value, incarnationId: 'incarnation:revocation-production' })
  const service = createEvolutionService({ store, signer, now: () => clock.value, rolloutSigners: { 'rollout-control': rolloutControl.publicKey }, revocationStatus: () => status.value, revocationSequence: () => sequence.value })
  const f = { db, clock, status, sequence, registry, candidate, manifest, grant, service }
  t.after(async () => { await service.close(); db.close() })
  return f
}
async function canary(f) {
  const draft = f.service.createCandidate({ experimentId: 'experiment:revocation', candidateId: 'candidate:revocation', manifest: f.candidate, parentArtifactDigest: f.registry.history()[0].artifact_digest, knownGood: genesis(), storeId: 'store:revocation' })
  f.service.startComparison(action(draft.experiment_id, draft.revision))
  const body = { schema_version: 'paired-evaluation/v1', candidate_artifact_digest: f.candidate.artifact_digest, known_good_digest: f.candidate.known_good_digest, outcome: 'success', product_release_evidence: true, task_ids: ['synthetic-task'] }
  const ready = f.service.completeComparison(action(draft.experiment_id, 2, { report: { ...body, report_hash: sha256Canonical(body) } }))
  const current = f.service.startRollout(action(ready.experiment_id, ready.revision, { manifest: f.manifest, grant: f.grant, verification: { now: new Date(NOW), logs: [], trusted_verifiers: [], trusted_chain_heads: [] } }))
  f.clock.value = NOW + 20
  f.registry.promote(knownGoodInputFromCandidate(f.candidate, f.registry.current()), f.registry.revision)
  const proofBody = { schema_version: 'rollout-proof/v1', status: 'promoted', manifest_hash: f.manifest.manifest_hash, candidate_artifact_digest: f.candidate.artifact_digest, previous_known_good_digest: f.manifest.known_good_digest, promoted_known_good: f.registry.current(), started_at: NOW, observed_at: NOW + 20, observation: { sample_count: 1, evidence: { 'synthetic-evidence': 'Pass' }, unauthorized_effect_attempts: 0, unknown_dynamic_effects: 0, effects_reconciled: true, quality: 1, p95_latency_ms: 1, error_budget_consumed: 0, rollback_drill: { succeeded: true, known_good_digest: f.manifest.known_good_digest } }, revocation: { sequence: 1, fresh: true, candidate_revoked: false }, stateful_switch: null, grant_outbox_ids: [] }
  return { current, proof: { ...proofBody, proof_hash: sha256Canonical(proofBody) } }
}

test('revoked candidates cannot promote even with an otherwise valid proof', async t => {
  const f = fixture(t), { current, proof } = await canary(f)
  f.status.value = { fresh: true, candidate_revoked: true }
  assert.throws(() => f.service.promote(action(current.experiment_id, current.revision, { knownGoodExpectedRevision: 1, proof })), { code: 'CANDIDATE_REVOKED' })
  assert.equal(f.service.getSnapshot().experiments[0].state, 'canary')
})

test('stale live revocation sequence and empty fresh feed cannot promote', async t => {
  const f = fixture(t), { current, proof } = await canary(f)
  f.sequence.value = 2
  assert.throws(() => f.service.promote(action(current.experiment_id, current.revision, { knownGoodExpectedRevision: 1, proof })), { code: 'REVOCATION_SEQUENCE_REGRESSION' })
  f.sequence.value = 1
  f.status.value = { fresh: false, candidate_revoked: false }
  assert.throws(() => f.service.promote(action(current.experiment_id, current.revision, { knownGoodExpectedRevision: 1, proof })), { code: 'CANDIDATE_REVOKED' })
})

test('production runtime initializes independent revocation signer and empty feed is not fresh', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-revocation-runtime-'))
  const db = openSqlite(':memory:'), options = { database: db, directory: dir, secret: Buffer.alloc(32, 7), signerId: 'test-evolution-revocation', now: () => NOW }
  let runtime = await createEvolutionRuntime(options)
  try {
    assert.equal(runtime.revocationFeed.head().sequence, 1)
    assert.equal(runtime.revocationFeed.status('unknown', NOW).fresh, true)
    assert.notEqual(runtime.revocationVault.getSigner().publicKey, runtime.vault.getSigner().publicKey)
  } finally { await runtime.close() }
  runtime = await createEvolutionRuntime(options)
  assert.equal(runtime.revocationFeed.head().sequence, 1)
  await runtime.close()
  db.close(); rmSync(dir, { recursive: true, force: true })
  const control = keys(), emptyDb = openSqlite(':memory:'), empty = new PersistentRevocationFeed({ database: emptyDb, signer: { signerId: 'control', privateKey: control, publicKey: control.publicKey }, now: () => NOW })
  assert.equal(empty.status('candidate', NOW).fresh, false)
  await empty.close(); emptyDb.close()
})
