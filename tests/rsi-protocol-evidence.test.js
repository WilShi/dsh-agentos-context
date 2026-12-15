import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { openSqlite } from '../src/context/sqlite.js'
import { PersistentEvaluationLedger } from '../src/context/evolution/evaluation-store.ts'
import { sealEvaluationDataset, sealEvaluationGrant, runPairedEvaluation, retainedTaskFamilyHash, anchorSetHash } from '../src/context/evolution/evaluation.ts'
import { evaluateAnswerEvidence } from '../src/context/answer-quality.js'
import { sha256Canonical } from '../src/evidence/canonical.ts'
import { signRsiPreRegistration, verifyRsiPreRegistration, AppendOnlyRsiRegistry, RsiCertifier, verifyRsiCertification } from '../src/context/evolution/rsi.ts'

const NOW = 1_800_000_000_000
const reserve = { token_count: 10, cost_micros: 10, wall_clock_ms: 1 }
const generations = ['RSI-G0', 'RSI-G1', 'RSI-G2', 'RSI-G3']
const generationQuality = { 'RSI-G0': 0, 'RSI-G1': 0.5, 'RSI-G2': 0.75, 'RSI-G3': 1 }
function keys() { const pair = generateKeyPairSync('ed25519'); return { publicKey: pair.publicKey.export({ format: 'jwk' }).x, privateKey: pair.privateKey.export({ format: 'jwk' }).d } }
function task(id, index) {
  const expected = ['green', 'blue', '42', 'alpha'][index]
  return { task_id: id, payload: { index, question: 'What is the answer?', expectedAnswer: expected, evidence: [{ id: id + ':e1', content: 'The synthetic answer is ' + expected + '.' }] }
}
}
function dataset(index) {
  const family = { family_id: 'family:rsi-' + index, boundary: 'synthetic', tasks: [0, 1, 2, 3].map(i => task('task:rsi-' + index + '-' + i, i)) }
  const anchor = { anchor_id: 'anchor:public', boundary: 'synthetic', tasks: [0, 1, 2, 3].map(i => task('task:anchor-' + i, i)) }
  return sealEvaluationDataset({ dataset_id: 'dataset:rsi-' + index, version: 1, retained_task_families: [family], anchor_set: anchor })
}
function evaluate({ generation, payload }) {
  const correct = generation !== 'RSI-G0'
  const answer = correct ? payload.expectedAnswer : 'insufficient evidence'
  const citations = correct ? payload.evidence.map(item => ({ id: item.id, quote: item.content })) : []
  const sources = Object.fromEntries(payload.evidence.map(item => [item.id, item.content]))
  const evaluation = evaluateAnswerEvidence({ answer, citations, sources, expectedAnswer: payload.expectedAnswer })
  return { score: evaluation.answerAccuracy === 1 && evaluation.citationSupportRate === 1 && evaluation.unsupportedClaims === 0 ? generationQuality[generation] : 0, usage: reserve }
}

test('synthetic RSI-G0→G3 protocol measures, replays and signs only actual paired evidence', async () => {
  const control = keys(), certifierKey = keys(), ledger = new PersistentEvaluationLedger({ database: openSqlite(':memory:'), writerId: 'writer:rsi-protocol' })
  const datasets = [0, 1, 2].map(dataset)
  const pairs = datasets.map((dataset, index) => ({
    pair_id: 'pair:rsi-' + (index + 1), parent: generations[index], child: generations[index + 1], dataset_manifest_hash: dataset.dataset_manifest_hash,
    retained_task_family_hash: retainedTaskFamilyHash(dataset.manifest.retained_task_families[0]), anchor_set_hash: anchorSetHash(dataset.manifest.anchor_set),
    seeds: [11 + index * 2, 22 + index * 2], repeats: 2, minimum_effect: 0.1, confidence_level: 0.95, multiple_comparison: 'holm', futility_bound: 0.02,
    max_budget: { token_count: 10000, compute_ms: 10000, wall_clock_ms: 60000, cost_micros: 100000, human_review_count: 1 },
  }))
  const registration = signRsiPreRegistration({ protocol_id: 'rsi:synthetic-protocol', version: 1, anchor_set_hash: pairs[0].anchor_set_hash, signer_id: 'control', pairs }, NOW - 1000, control)
  verifyRsiPreRegistration(registration, { signers: { control: control.publicKey }, now: NOW })
  const registry = new AppendOnlyRsiRegistry({ signers: { control: control.publicKey }, now: () => NOW })
  registry.append(registration)
  const reports = []
  for (const [index, pair] of pairs.entries()) {
    const currentDataset = datasets[index]
    const grants = {}
    for (const arm of ['parent', 'candidate', 'rsi_g0']) {
      const grant = sealEvaluationGrant({ grant_id: 'grant:' + pair.pair_id + ':' + arm, dataset_manifest_hash: pair.dataset_manifest_hash, retained_task_family_hash: pair.retained_task_family_hash, boundary: 'synthetic', hidden_excluded: true, endpoint: { kind: 'local', uri: '' }, model: 'local-heuristic', retention: 'none', budget: { call_count: 64, token_count: 10000, cost_micros: 100000, wall_clock_ms: 60000 }, not_after: NOW + 100000, nonce: 'nonce:' + pair.pair_id + ':' + arm })
      ledger.issue(grant)
      grants[arm] = { grant_id: grant.grant_id, endpoint: grant.endpoint, model: grant.model, retention: grant.retention }
    }
    const report = await runPairedEvaluation({
      dataset: currentDataset, family_id: currentDataset.manifest.retained_task_families[0].family_id,
      expected_dataset_hash: pair.dataset_manifest_hash, expected_retained_hash: pair.retained_task_family_hash, expected_anchor_hash: pair.anchor_set_hash,
      parent_generation: pair.parent, candidate_generation: pair.child, candidate_artifact_digest: sha256Canonical('candidate:' + pair.pair_id), known_good_digest: sha256Canonical('known-good:' + pair.pair_id),
      evaluator: evaluate, ledger, grants, reserve: () => reserve, now: () => NOW + index, minimum_effect: 0.1, futility_bound: 0.02,
    })
    assert.equal(report.outcome, 'success')
    assert.equal(report.trials.length, 24)
    reports.push(report)
  }
  const independent = reports.map((report, index) => {
    const family = datasets[index].manifest.retained_task_families[0]
    const anchorIds = new Set(datasets[index].manifest.anchor_set.tasks.map(task => task.task_id))
    const taskMap = new Map([...family.tasks, ...datasets[index].manifest.anchor_set.tasks].map(task => [task.task_id, task.payload]))
    const replay = report.trials.every(trial => evaluate({ generation: trial.generation, payload: taskMap.get(trial.task_id) }).score === trial.score)
    const contamination = family.tasks.every(task => !anchorIds.has(task.task_id))
    const outboxIds = new Set(ledger.outbox().map(row => row.outbox_id))
    const complete = report.trials.every(trial => outboxIds.has(trial.outbox_id))
    return { replay_passed: replay, contamination_check_passed: contamination, complete_trial_ledger: complete }
  })
  const consumedBudgets = pairs.map(pair => {
    const calls = ledger.outbox().filter(row => row.call_id.startsWith(pair.dataset_manifest_hash))
    return { token_count: calls.reduce((sum, row) => sum + row.reserved.token_count, 0), compute_ms: calls.length, wall_clock_ms: calls.reduce((sum, row) => sum + row.reserved.wall_clock_ms, 0), cost_micros: calls.reduce((sum, row) => sum + row.reserved.cost_micros, 0), human_review_count: 0 }
  })
  const certifier = new RsiCertifier({ registrationSigners: { control: control.publicKey }, certifier: { id: 'independent-certifier', privateKey: certifierKey, publicKey: certifierKey.publicKey }, now: () => NOW + 100 })
  const certification = certifier.certify({ registration, reports, evaluation_started_at: [NOW, NOW + 1, NOW + 2], consumed_budgets: consumedBudgets, independent, product_quality_passed: true })
  assert.equal(certification.outcome, 'success')
  assert.equal(certification.claim, 'limited-rsi-certified')
  assert.equal(certification.continuation_allowed, true)
  assert.equal(certification.product_release.release_allowed, true)
  verifyRsiCertification(certification, certifierKey.publicKey)
  const stopped = reports.map((report, index) => {
    if (index !== 1) return report
    const body = { ...report, effect_size: 0, outcome: 'failure' }
    delete body.report_hash
    return { ...body, report_hash: sha256Canonical(body) }
  })
  assert.throws(() => certifier.certify({ registration, reports: stopped, evaluation_started_at: [NOW, NOW + 1, NOW + 2], consumed_budgets: consumedBudgets, independent, product_quality_passed: true }), { code: 'FUTILITY_BOUND_EXCEEDED' })
  console.log(JSON.stringify({ ok: true, syntheticRestrictedEvidence: true, certification: certification.claim, pairs: reports.length, trials: reports.reduce((sum, report) => sum + report.trials.length, 0), futilityRejected: true, realRsiClaimed: false }))
  await ledger.close()
})