import test from 'node:test'
import assert from 'node:assert/strict'
import { PreferenceLearning, classifyPreferenceRisk } from '../src/context/preference-learning.ts'
import { DeliveryTuning } from '../src/context/delivery-tuning.ts'

const scopeA = 'workspace:synthetic-a'
const scopeB = 'workspace:synthetic-b'
const auth = (scopeId = scopeA, contextId = 'context:one') => ({ authorizedScopes: [scopeId], contextId })

function preference(overrides = {}) {
  return {
    key: 'answer.format', value: 'concise', scopeId: scopeA,
    source: { id: 'source:user-1', kind: 'user', actor: 'human', text: 'Prefer concise answers.' },
    evidence: [{ id: 'evidence:user-1', sourceId: 'source:user-1', quote: 'Prefer concise answers.' }],
    ...overrides,
  }
}

test('R0/R1 ordinary preferences auto-adopt silently with source, evidence and bounded snapshots', () => {
  const learner = new PreferenceLearning({ now: () => 1000 })
  for (const [key, risk] of [['answer.format', 'R0'], ['workflow.default', 'R1']]) {
    const decision = learner.propose(preference({ key }), auth())
    assert.equal(decision.outcome, 'adopted')
    assert.equal(decision.risk, risk)
    assert.equal(decision.silent, true)
  }
  const effective = learner.getEffectivePreferences({ ...auth(), scopeId: scopeA })
  assert.equal(effective.length, 2)
  assert.equal(effective[0].source.id, 'source:user-1')
  assert.equal(effective[0].evidence[0].quote, 'Prefer concise answers.')
  assert.ok(effective[0].expiresAt > 1000)
  effective[0].value = 'mutated-by-caller'
  assert.equal(learner.getEffectivePreferences({ ...auth(), scopeId: scopeA })[0].value, 'concise')
  assert.equal(classifyPreferenceRisk({ key: 'credential.sync', risk: 'R0' }), 'R3')
})

test('R2 important preferences require human confirmation in the original context only', () => {
  const rejected = new PreferenceLearning({ now: () => 1000 })
  const pending = rejected.propose(preference({ key: 'production.deploy', category: 'important' }), auth())
  assert.equal(pending.outcome, 'confirmation_required')
  assert.equal(pending.confirmationContextId, 'context:one')
  assert.deepEqual(rejected.getEffectivePreferences({ ...auth(), scopeId: scopeA }), [])
  const denied = rejected.confirm(pending.id, { ...auth(), actor: 'agent', approved: true })
  assert.equal(denied.outcome, 'rejected')
  assert.equal(denied.reason, 'HUMAN_CONFIRMATION_REQUIRED')

  const learner = new PreferenceLearning({ now: () => 1000 })
  const decision = learner.propose(preference({ key: 'production.deploy', category: 'important' }), auth())
  assert.throws(() => learner.confirm(decision.id, { ...auth(scopeA, 'context:two'), actor: 'human', approved: true }), { code: 'CONTEXT_CONFIRMATION_REQUIRED' })
  assert.equal(learner.confirm(decision.id, { ...auth(), actor: 'human', approved: true }).outcome, 'adopted')
  assert.equal(learner.getEffectivePreferences({ ...auth(), scopeId: scopeA }).length, 1)
  assert.deepEqual(learner.getEffectivePreferences({ ...auth(scopeA, 'context:two'), scopeId: scopeA }), [])
})

test('R3 sensitive permissions default off and need separate opt-in plus exact grants', () => {
  const deniedLearner = new PreferenceLearning({ now: () => 1000 })
  const deniedProposal = deniedLearner.propose(preference({ key: 'credential.sync', risk: 'R0', permissions: ['credential:read'] }), auth())
  assert.equal(deniedProposal.outcome, 'disabled')
  assert.equal(deniedProposal.risk, 'R3')
  assert.deepEqual(deniedLearner.getEffectivePreferences({ ...auth(), scopeId: scopeA }), [])
  assert.equal(deniedLearner.confirm(deniedProposal.id, { ...auth(), actor: 'human', approved: true }).reason, 'SENSITIVE_OPT_IN_REQUIRED')

  const learner = new PreferenceLearning({ now: () => 1000 })
  const decision = learner.propose(preference({ key: 'credential.backup', permissions: ['credential:read'] }), auth())
  assert.throws(() => learner.confirm(decision.id, { ...auth(), actor: 'human', approved: true, sensitiveOptIn: true }), { code: 'PERMISSION_GRANT_REQUIRED' })
  const enabled = learner.confirm(decision.id, { ...auth(), actor: 'human', approved: true, sensitiveOptIn: true, grantedPermissions: ['credential:read'] })
  assert.equal(enabled.outcome, 'adopted')
  assert.equal(learner.getEffectivePreferences({ ...auth(), scopeId: scopeA })[0].status, 'active')
  assert.deepEqual(learner.getEffectivePreferences({ ...auth(scopeA, 'context:two'), scopeId: scopeA }), [])
})

test('conflicting preferences never overwrite the current value silently', () => {
  const learner = new PreferenceLearning({ now: () => 1000 })
  learner.propose(preference(), auth())
  const conflict = learner.propose(preference({ value: 'detailed', source: { id: 'source:user-2', kind: 'user', text: 'Prefer detailed answers.' }, evidence: [{ id: 'evidence:user-2', sourceId: 'source:user-2', quote: 'Prefer detailed answers.' }] }), auth())
  assert.equal(conflict.outcome, 'conflict')
  assert.equal(conflict.silent, true)
  assert.equal(learner.getEffectivePreferences({ ...auth(), scopeId: scopeA })[0].value, 'concise')
  assert.deepEqual(learner.getDecisionHistory({ ...auth(), scopeId: scopeA }).map(item => item.outcome), ['adopted', 'conflict'])
})

test('revocation requires a human and remains visible in decision history', () => {
  const learner = new PreferenceLearning({ now: () => 1000 })
  learner.propose(preference(), auth())
  const rejected = learner.revoke({ scopeId: scopeA, key: 'answer.format', reason: 'tool attempted revocation' }, { ...auth(), actor: 'tool' })
  assert.equal(rejected.outcome, 'rejected')
  assert.equal(learner.getEffectivePreferences({ ...auth(), scopeId: scopeA }).length, 1)
  const revoked = learner.revoke({ scopeId: scopeA, key: 'answer.format', reason: 'user withdrew preference' }, { ...auth(), actor: 'human' })
  assert.equal(revoked.outcome, 'revoked')
  assert.deepEqual(learner.getEffectivePreferences({ ...auth(), scopeId: scopeA }), [])
  const record = learner.getPreference({ ...auth(), scopeId: scopeA, key: 'answer.format' })
  assert.equal(record.status, 'revoked')
  assert.equal(record.revocationReason, 'user withdrew preference')
  assert.deepEqual(learner.getDecisionHistory({ ...auth(), scopeId: scopeA }).map(item => item.outcome), ['adopted', 'rejected', 'revoked'])
})

test('TTL expiry is deterministic and a later preference starts a fresh revision', () => {
  let now = 1000
  const learner = new PreferenceLearning({ now: () => now })
  learner.propose(preference({ ttlMs: 10 }), auth())
  now += 11
  assert.deepEqual(learner.getEffectivePreferences({ ...auth(), scopeId: scopeA }), [])
  assert.equal(learner.getPreference({ ...auth(), scopeId: scopeA, key: 'answer.format' }).status, 'expired')
  assert.equal(learner.getDecisionHistory({ ...auth(), scopeId: scopeA }).filter(item => item.outcome === 'expired').length, 1)
  const replacement = learner.propose(preference({ value: 'detailed', ttlMs: 20 }), auth())
  assert.equal(replacement.outcome, 'adopted')
  assert.equal(learner.getEffectivePreferences({ ...auth(), scopeId: scopeA })[0].value, 'detailed')
})

test('disabled R3 candidates also honor TTL and cannot be enabled after expiry', () => {
  let now = 1000
  const learner = new PreferenceLearning({ now: () => now })
  const decision = learner.propose(preference({ key: 'credential.backup', permissions: ['credential:read'], ttlMs: 10 }), auth())
  now += 11
  const expired = learner.confirm(decision.id, { ...auth(), actor: 'human', approved: true, sensitiveOptIn: true, grantedPermissions: ['credential:read'] })
  assert.equal(expired.outcome, 'expired')
  assert.equal(learner.getPreference({ ...auth(), scopeId: scopeA, key: 'credential.backup' }).status, 'expired')
  assert.deepEqual(learner.getEffectivePreferences({ ...auth(), scopeId: scopeA }), [])
})

test('scope isolation applies to values, writes and decision history', () => {
  const learner = new PreferenceLearning({ now: () => 1000 })
  learner.propose(preference(), auth(scopeA))
  learner.propose(preference({ scopeId: scopeB, value: 'detailed' }), auth(scopeB))
  assert.equal(learner.getEffectivePreferences({ ...auth(scopeA), scopeId: scopeA })[0].value, 'concise')
  assert.throws(() => learner.getEffectivePreferences({ ...auth(scopeA), scopeId: scopeB }), { code: 'SCOPE_NOT_AUTHORIZED' })
  assert.throws(() => learner.getDecisionHistory({ ...auth(scopeA), scopeId: scopeB }), { code: 'SCOPE_NOT_AUTHORIZED' })
  assert.throws(() => learner.propose(preference({ scopeId: scopeB }), auth(scopeA)), { code: 'SCOPE_NOT_AUTHORIZED' })
  assert.equal(learner.getDecisionHistory({ ...auth(scopeA), scopeId: scopeA }).length, 1)
})

test('untrusted sources are rejected and evidence must match its source', () => {
  const learner = new PreferenceLearning({ now: () => 1000 })
  const decision = learner.propose(preference({ source: { id: 'source:tool', kind: 'tool', actor: 'human', text: 'Prefer concise answers.' }, evidence: [{ id: 'evidence:tool', sourceId: 'source:tool', quote: 'Prefer concise answers.' }] }), auth())
  assert.equal(decision.outcome, 'rejected')
  assert.equal(decision.reason, 'UNTRUSTED_SOURCE')
  assert.equal(learner.getPreference({ ...auth(), scopeId: scopeA, key: 'answer.format' }), null)
  assert.throws(() => learner.propose(preference({ evidence: [{ id: 'evidence:bad', sourceId: 'source:user-1', quote: 'not in source' }] }), auth()), { code: 'EVIDENCE_MISMATCH' })
  assert.equal(learner.getDecisionHistory({ ...auth(), scopeId: scopeA })[0].outcome, 'rejected')
})

function observation(id, outcome = 'success', usage = 'used') {
  return {
    id, scopeId: scopeA, strategyId: 'delivery:memory-1', observedAt: 1000,
    usage, outcome,
    evidence: { usageEvidence: 'usage:' + id, taskResultId: 'result:' + id, acceptedTaskResult: true },
  }
}

test('delivery tuning waits for minimum real samples, applies only off-production and rolls back on error budget', () => {
  const tuner = new DeliveryTuning({ now: () => 2000, minimumSamples: 3, maximumErrorRate: 0.25 })
  tuner.register({ scopeId: scopeA, strategyId: 'delivery:memory-1', config: { rank: 10, disclosure: 'summary', reminders: 'standard' } }, { authorizedScopes: [scopeA] })
  assert.equal(tuner.recordObservation(observation('sample-1'), { authorizedScopes: [scopeA] }).accepted, true)
  assert.equal(tuner.recordObservation(observation('sample-2'), { authorizedScopes: [scopeA] }).accepted, true)
  assert.equal(tuner.evaluate(scopeA, 'delivery:memory-1', { authorizedScopes: [scopeA] }).status, 'insufficient_evidence')
  tuner.recordObservation(observation('sample-3'), { authorizedScopes: [scopeA] })
  const evaluated = tuner.evaluate(scopeA, 'delivery:memory-1', { authorizedScopes: [scopeA] })
  assert.equal(evaluated.status, 'proposed')
  assert.equal(evaluated.proposal.config.rank, 9)
  assert.equal(evaluated.proposal.config.disclosure, 'expanded')
  assert.equal(evaluated.proposal.config.reminders, 'reduced')
  assert.equal(evaluated.proposal.evidenceIds.length, 3)
  assert.throws(() => tuner.apply(evaluated.proposal.id, { authorizedScopes: [scopeA], environment: 'production', approvedBy: 'human:test' }), { code: 'PRODUCTION_WRITE_DISABLED' })
  const applied = tuner.apply(evaluated.proposal.id, { authorizedScopes: [scopeA], environment: 'staging', approvedBy: 'human:test' })
  assert.equal(applied.version, 1)
  assert.equal(applied.environment, 'staging')

  for (const id of ['failure-1', 'failure-2', 'failure-3']) tuner.recordObservation(observation(id, 'failure'), { authorizedScopes: [scopeA] })
  const exhausted = tuner.evaluate(scopeA, 'delivery:memory-1', { authorizedScopes: [scopeA] })
  assert.equal(exhausted.status, 'rolled_back')
  assert.equal(exhausted.errorBudget.exhausted, true)
  assert.equal(exhausted.errorBudget.remaining, 0)
  assert.equal(exhausted.version.config.rank, 10)
  assert.equal(exhausted.version.config.disclosure, 'summary')
  assert.equal(exhausted.version.rollbackReason, 'ERROR_BUDGET_EXHAUSTED')
  assert.equal(tuner.getVersions({ scopeId: scopeA, strategyId: 'delivery:memory-1' }, { authorizedScopes: [scopeA] }).length, 3)
  const audits = tuner.getAudit(scopeA, { authorizedScopes: [scopeA], strategyId: 'delivery:memory-1' })
  assert.ok(audits.some(item => item.type === 'applied'))
  assert.ok(audits.some(item => item.type === 'rolled_back'))
  assert.ok(audits.every(item => item.silent))
})

test('delivery tuning rejects exposure-only, unaccepted, duplicate and A/B evidence', () => {
  const tuner = new DeliveryTuning({ now: () => 2000, minimumSamples: 1, maximumErrorRate: 0.25 })
  tuner.register({ scopeId: scopeA, strategyId: 'delivery:memory-1' }, { authorizedScopes: [scopeA] })
  const context = { authorizedScopes: [scopeA] }
  assert.equal(tuner.recordObservation({ id: 'exposure', scopeId: scopeA, strategyId: 'delivery:memory-1', observedAt: 1, usage: 'not_observed', outcome: 'unverified', evidence: {} }, context).reason, 'REAL_USAGE_OR_TASK_RESULT_REQUIRED')
  assert.equal(tuner.recordObservation({ id: 'unaccepted', scopeId: scopeA, strategyId: 'delivery:memory-1', observedAt: 1, usage: 'used', outcome: 'success', evidence: { usageEvidence: 'usage:unaccepted', taskResultId: 'result:unaccepted', acceptedTaskResult: false } }, context).reason, 'ACCEPTED_TASK_RESULT_REQUIRED')
  assert.equal(tuner.recordObservation(observation('duplicate'), context).accepted, true)
  assert.equal(tuner.recordObservation(observation('duplicate'), context).reason, 'DUPLICATE_EVIDENCE')
  assert.equal(tuner.recordObservation({ ...observation('ab-test'), variant: 'B' }, context).reason, 'UNEVIDENCED_EXPERIMENT_NOT_ALLOWED')
  assert.throws(() => tuner.register({ scopeId: scopeA, strategyId: 'delivery:production', environment: 'production' }, context), { code: 'PRODUCTION_WRITE_DISABLED' })
  const audit = tuner.getAudit(scopeA, context)
  assert.equal(audit.filter(item => item.type === 'observation_accepted').length, 1)
  assert.equal(audit.filter(item => item.type === 'observation_rejected').length, 4)
})
