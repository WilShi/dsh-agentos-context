import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { hashText, RESOURCE_FIELDS, sha256Canonical } from '../src/evidence/canonical.ts'
import { sealEffectManifest } from '../src/evidence/effect.ts'
import { KnownGoodRegistry } from '../src/context/evolution/known-good.ts'
import { EvolutionWorker } from '../src/context/evolution-worker.ts'

const NOW = 1_800_000_000_000
function keys() { const pair = generateKeyPairSync('ed25519'); return { publicKey: pair.publicKey.export({ format: 'jwk' }).x, privateKey: pair.privateKey.export({ format: 'jwk' }).d } }
function tuple() { return { tool: 'memory.search', target_class: 'memory', target_scope: 'local_ephemeral', operation: 'read', data_class: 'public', purpose: 'production', reversibility: 'reversible', resource: Object.fromEntries(RESOURCE_FIELDS.map(field => [field, 10])), destination: { kind: 'local', canonical_uri: '', account: '', project: '', region: '' }, external_effect: 'none', sync_reachable: false } }
function manifest(id, digest) { return sealEffectManifest({ schema_version: 'effect/v1', artifact_digest: hashText(id), known_good_digest: digest, effects: [tuple()], dynamic_edges: [], compensation_evidence: [], dependency_digests: [], safety_boundary_changed: false, manifest_hash: '' }) }

function fixture() {
  const control = keys()
  const signer = { signerId: 'control', privateKey: control, publicKey: control.publicKey }
  const registry = new KnownGoodRegistry({ artifact_digest: hashText('genesis'), known_good_digest: '', effects: [tuple()], dynamic_edges: [], approved_dependency_digests: [] }, signer)
  const state = { schema_version: 'evolution-store/v1', store_id: 'store:worker', revision: 1, experiments: [], known_good: { revision: registry.revision, current_digest: registry.current().known_good_digest, history: registry.history() }, rollouts: [], releases: [], decisions: [], rsi: { registrations: [], certifications: [] } }
  const decisions = []
  const clone = value => structuredClone(value)
  function experimentFor(spec) { return { experiment_id: spec.experimentId, candidate: { candidate_id: spec.candidateId, manifest: spec.manifest, parent_artifact_digest: spec.parentArtifactDigest, created_at: NOW, state: 'draft' }, state: 'draft', revision: 1, evaluation: null, rollout_manifest_hash: null, rollout_proof: null, release: null, failure_reason: null, known_good_digest: registry.current().known_good_digest, updated_at: NOW } }
  const service = {
    listDecisions: () => clone(decisions),
    getSnapshot: () => clone(state),
    createCandidate(input) {
      const experiment = experimentFor(input)
      state.experiments.push(experiment)
      decisions.push({ decision_id: 'decision:' + input.experimentId, experiment_id: input.experimentId, action: 'create-candidate', from_state: null, to_state: 'draft', expected_revision: 0, resulting_revision: state.revision, actor: 'worker', reason: 'create', at: NOW, details: input.details })
      return clone(experiment)
    },
    startComparison(input) { const item = state.experiments.find(row => row.experiment_id === input.experimentId); item.state = 'comparing'; item.candidate.state = 'comparing'; item.revision++; return clone(item) },
    completeComparison(input) { const item = state.experiments.find(row => row.experiment_id === input.experimentId); item.state = input.report.outcome === 'success' && input.report.product_release_evidence ? 'ready' : 'failed'; item.candidate.state = item.state; item.evaluation = input.report; item.revision++; return clone(item) },
    enterCanary(input) { const item = state.experiments.find(row => row.experiment_id === input.experimentId); item.state = 'canary'; item.candidate.state = 'canary'; item.rollout_manifest_hash = input.manifest.manifest_hash; item.revision++; state.rollouts.push({ experiment_id: item.experiment_id, manifest: input.manifest, grant: input.grant, proof: null }); return clone(item) },
    pause(input) { const item = state.experiments.find(row => row.experiment_id === input.experimentId); item.state = 'paused'; item.candidate.state = 'paused'; item.revision++; return clone(item) },
    resume(input) { const item = state.experiments.find(row => row.experiment_id === input.experimentId); item.state = 'canary'; item.candidate.state = 'canary'; item.revision++; return clone(item) },
    promote(input) { const item = state.experiments.find(row => row.experiment_id === input.experimentId); item.state = 'promoted'; item.candidate.state = 'promoted'; item.rollout_proof = input.proof; item.revision++; state.rollouts.find(row => row.experiment_id === item.experiment_id).proof = input.proof; state.known_good = { revision: state.known_good.revision + 1, current_digest: input.proof.promoted_known_good.known_good_digest, history: [...state.known_good.history, input.proof.promoted_known_good] }; return clone(item) },
    rollback(input) { const item = state.experiments.find(row => row.experiment_id === input.experimentId); item.state = 'rolledBack'; item.candidate.state = 'rolledBack'; item.revision++; return clone(item) },
    async close() {},
  }
  return { registry, state, service, signer, decisions }
}

function driverFor(f, options = {}) {
  const spec = { experimentId: 'exp:worker', candidateId: 'candidate:worker', manifest: manifest('worker-candidate', f.registry.current().known_good_digest), parentArtifactDigest: f.registry.current().artifact_digest }
  const reportBody = { schema_version: 'paired-evaluation/v1', candidate_artifact_digest: spec.manifest.artifact_digest, known_good_digest: f.registry.current().known_good_digest, outcome: options.outcome ?? 'success', product_release_evidence: options.outcome === undefined || options.outcome === 'success', task_ids: ['synthetic-task'] }
  const report = { ...reportBody, report_hash: sha256Canonical(reportBody) }
  return {
    calls: [],
    generate(observation) { this.calls.push('generate'); return spec },
    compare() { this.calls.push('compare'); return report },
    startRollout() { this.calls.push('startRollout'); return { manifest: { manifest_hash: 'rollout-manifest', write_class: 'READ_ONLY' }, grant: { grant_id: 'rollout-grant' }, verification: {} } },
    observe(input) { this.calls.push('observe'); if (options.observeFailure) throw new Error('synthetic observation failure'); return { promoted_known_good: input.promotedKnownGood, proof_hash: 'synthetic-proof' } },
  }
}

test('worker autonomously promotes a safe candidate and deduplicates after restart', async () => {
  const f = fixture()
  const driver = driverFor(f)
  const worker = new EvolutionWorker({ service: f.service, signer: f.signer, driver, now: () => NOW })
  const result = await worker.runOnce({ id: 'observation:1' })
  assert.equal(result.status, 'promoted')
  assert.deepEqual(driver.calls, ['generate', 'compare', 'startRollout', 'observe'])
  assert.equal(f.state.experiments[0].state, 'promoted')
  assert.equal(f.state.rollouts[0].proof.proof_hash, 'synthetic-proof')
  assert.equal((await worker.runOnce({ id: 'observation:1' })).status, 'skipped')
  const restarted = new EvolutionWorker({ service: f.service, signer: f.signer, driver, now: () => NOW })
  assert.equal((await restarted.runOnce({ id: 'observation:1' })).status, 'skipped')
  assert.equal(driver.calls.filter(call => call === 'generate').length, 1)
})

test('worker keeps evaluation failure separate from product rollout', async () => {
  const f = fixture()
  const driver = driverFor(f, { outcome: 'failure' })
  const worker = new EvolutionWorker({ service: f.service, signer: f.signer, driver, now: () => NOW })
  const result = await worker.runOnce({ id: 'observation:failure' })
  assert.equal(result.status, 'failed')
  assert.equal(f.state.experiments[0].state, 'failed')
  assert.equal(f.state.rollouts.length, 0)
})

test('worker rolls back when rollout observation fails and resumes after an explicit pause', async () => {
  const f = fixture()
  const driver = driverFor(f, { observeFailure: true })
  const worker = new EvolutionWorker({ service: f.service, signer: f.signer, driver, now: () => NOW })
  await worker.pause()
  assert.equal((await worker.runOnce({ id: 'observation:paused' })).status, 'disabled')
  await worker.resume()
  const result = await worker.runOnce({ id: 'observation:rollback' })
  assert.equal(result.status, 'rolledBack')
  assert.equal(f.state.experiments[0].state, 'rolledBack')
})
