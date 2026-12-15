import test from 'node:test'
import assert from 'node:assert/strict'
import { createContextRpcHandler } from '../src/context/rpc-service.js'

function fixture(initialState = 'canary') {
  const experiment = {
    experiment_id: 'exp:1', revision: 4, updated_at: 1,
    candidate: { candidate_id: 'candidate:1', state: initialState, manifest: { artifact_digest: 'a'.repeat(64) } },
    state: initialState, evaluation: { outcome: 'success', effect_size: 0.25, confidence_interval_lower: 0.1, confidence_interval_upper: 0.4, product_release_evidence: true, task_ids: ['t1', 't2'], arms: { parent: { score: 0.7, completed: 4, failed: 0 }, candidate: { score: 0.8, completed: 4, failed: 0 } } }, rollout_manifest_hash: 'b'.repeat(64), rollout_proof: null,
    release: null, failure_reason: null, known_good_digest: 'c'.repeat(64),
  }
  const state = { experiments: [experiment], rollouts: [{ experiment_id: 'exp:1', manifest: { scope: { traffic_percent: 25 } }, proof: null }], known_good: { revision: 7 } }
  const calls = []
  const evolution = {
    getSnapshot: () => state,
    async pause(input) { calls.push(['pause', input]); experiment.state = 'paused'; experiment.candidate.state = 'paused'; return { ...experiment, revision: input.expectedRevision + 1 } },
    async resume(input) { calls.push(['resume', input]); experiment.state = 'canary'; experiment.candidate.state = 'canary'; return { ...experiment, revision: input.expectedRevision + 1 } },
    async rollback(input) { calls.push(['rollback', input]); experiment.state = 'rolledBack'; experiment.candidate.state = 'rolledBack'; return { ...experiment, revision: input.expectedRevision + 1 } },
    async promote(input) { calls.push(['promote', input]); experiment.state = 'promoted'; experiment.candidate.state = 'promoted'; experiment.rollout_proof = input.proof; state.rollouts[0].proof = input.proof; return { ...experiment, revision: input.expectedRevision + 1 } },
  }
  return { state, experiment, calls, handler: createContextRpcHandler({ service: {}, config: {}, evolution }) }
}

test('candidate RPC performs pause, resume and rollback through the real service facade', async () => {
  const f = fixture('canary')
  const paused = await f.handler('experiments/candidate', { experimentId: 'exp:1', candidateId: 'candidate:1', action: 'pauseRollout', expectedRevision: 4, reason: 'pause test' })
  assert.equal(paused.rollout.status, 'paused')
  const resumed = await f.handler('experiments/candidate', { experimentId: 'exp:1', candidateId: 'candidate:1', action: 'startRollout', expectedRevision: 4, reason: 'resume test' })
  assert.equal(resumed.rollout.status, 'canary')
  const rolledBack = await f.handler('experiments/candidate', { experimentId: 'exp:1', candidateId: 'candidate:1', action: 'rollback', expectedRevision: 4, reason: 'rollback test' })
  assert.equal(rolledBack.rollout.status, 'rolledBack')
  assert.deepEqual(f.calls.map(call => call[0]), ['pause', 'resume', 'rollback'])
})

test('candidate RPC requires stored proof for promotion and rejects missing evidence or stale revisions', async () => {
  const f = fixture('canary')
  await assert.rejects(f.handler('experiments/candidate', { experimentId: 'exp:1', candidateId: 'candidate:1', action: 'promote', expectedRevision: 4, reason: 'no proof' }), { code: 'EVIDENCE_REQUIRED' })
  f.state.rollouts[0].proof = { proof_hash: 'synthetic-proof', observation: { sample_count: 8 } }
  const promoted = await f.handler('experiments/candidate', { experimentId: 'exp:1', candidateId: 'candidate:1', action: 'promote', expectedRevision: 4, reason: 'proof supplied' })
  assert.equal(promoted.rollout.status, 'promoted')
  assert.equal(promoted.rollout.percentage, 25)
  assert.equal(promoted.rollout.sampleCount, 8)
  assert.equal(promoted.evaluation.effectSize, 0.25)
  assert.equal(promoted.evaluation.confidenceIntervalLower, 0.1)
  assert.equal(f.calls.at(-1)[1].proof.proof_hash, 'synthetic-proof')
  await assert.rejects(f.handler('experiments/candidate', { experimentId: 'exp:1', candidateId: 'candidate:1', action: 'pauseRollout', expectedRevision: 3, reason: 'stale' }), { code: 'REVISION_CONFLICT' })
  await assert.rejects(f.handler('experiments/candidate', { experimentId: 'exp:1', candidateId: 'candidate:1', action: 'startRollout', expectedRevision: 4, reason: 'not paused' }), { code: 'EVIDENCE_REQUIRED' })
})
