import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { openSqlite } from '../src/context/sqlite.js'
import { PersistentEvaluationLedger } from '../src/context/evolution/evaluation-store.ts'
import { sealEvaluationDataset, sealEvaluationGrant, retainedTaskFamilyHash } from '../src/context/evolution/evaluation.ts'
import { sealPayloadAbiTemplate, runEvaluationWithAbi } from '../src/context/evolution/payload-abi.ts'

const NOW = 1_800_000_000_000
const reserve = { token_count: 10, cost_micros: 10, wall_clock_ms: 10 }
function sha(text) { return 'sha256:' + createHash('sha256').update(text).digest('hex') }
function fixture() {
  const dataset = sealEvaluationDataset({
    dataset_id: 'dataset:abi', version: 1,
    retained_task_families: [{ family_id: 'family:abi', boundary: 'synthetic', tasks: [{ task_id: 'task:abi', payload: { revision_id: 'rev:task-1' } }] }],
    anchor_set: { anchor_id: 'anchor:abi', boundary: 'synthetic', tasks: [{ task_id: 'anchor:abi', payload: { revision_id: 'rev:task-1' } }] },
  })
  const familyHash = retainedTaskFamilyHash(dataset.manifest.retained_task_families[0])
  const template = sealPayloadAbiTemplate({
    template_id: 'template:abi', dataset_manifest_hash: dataset.dataset_manifest_hash, retained_task_family_hash: familyHash,
    boundary: 'synthetic', hidden_excluded: true, endpoint: { kind: 'local', uri: '' }, model: 'local-test', retention: 'none',
    fields: [{ name: 'question', semantic_class: 'question' }, { name: 'evidence', semantic_class: 'evidence' }],
    system: 'Answer only from evidence.', user: 'Question: {{question}}\nEvidence: {{evidence}}', allowed_revision_ids: ['rev:task-1', 'rev:task-2'], max_bytes: 4096,
  })
  const grant = sealEvaluationGrant({ grant_id: 'eval:abi', dataset_manifest_hash: dataset.dataset_manifest_hash, retained_task_family_hash: familyHash, boundary: 'synthetic', hidden_excluded: true, endpoint: { kind: 'local', uri: '' }, model: 'local-test', retention: 'none', budget: { call_count: 2, token_count: 100, cost_micros: 1000, wall_clock_ms: 1000 }, not_after: NOW + 60_000, nonce: 'nonce:abi' })
  const content = { 'rev:task-1': 'The synthetic sky is green.', 'rev:task-2': 'The synthetic answer is 42.' }
  const loadEvidence = async ref => ({ revisionId: ref.revision_id, content: content[ref.revision_id] ?? 'not-allowed', sha256: sha(content[ref.revision_id] ?? 'not-allowed') })
  return { dataset, familyHash, template, grant, loadEvidence }
}

test('PayloadABI renders trusted evidence and persists atomic evaluation quotas', async () => {
  const f = fixture(), db = openSqlite(':memory:')
  const ledger = new PersistentEvaluationLedger({ database: db, writerId: 'writer:abi' })
  try {
    ledger.issue(f.grant)
    const calls = []
    const invoke = payload => { calls.push(payload); return { result: 'grounded', usage: reserve } }
    const first = await runEvaluationWithAbi({ grant: f.grant, template: f.template, evidenceRefs: { question: { revision_id: 'rev:task-1' }, evidence: { revision_id: 'rev:task-1' } }, loadEvidence: f.loadEvidence, ledger, reserve, now: NOW, call_id: 'call:abi-1', invoke })
    assert.equal(first.result, 'grounded')
    assert.match(calls[0].messages.at(-1).content, /green/u)
    assert.equal(first.receipt.status, 'succeeded')
    await Promise.all([
      runEvaluationWithAbi({ grant: f.grant, template: f.template, evidenceRefs: { question: { revision_id: 'rev:task-2' }, evidence: { revision_id: 'rev:task-2' } }, loadEvidence: f.loadEvidence, ledger, reserve, now: NOW + 1, call_id: 'call:abi-2', invoke }),
      runEvaluationWithAbi({ grant: f.grant, template: f.template, evidenceRefs: { question: { revision_id: 'rev:task-1' }, evidence: { revision_id: 'rev:task-1' } }, loadEvidence: f.loadEvidence, ledger, reserve, now: NOW + 1, call_id: 'call:abi-3', invoke }).catch(error => error),
    ])
    assert.equal(ledger.remaining(f.grant.grant_id).call_count, 0)
    assert.equal(ledger.outbox().filter(row => row.status === 'succeeded').length, 2)
    await ledger.close()
    const reopened = new PersistentEvaluationLedger({ database: db, writerId: 'writer:abi-restart' })
    assert.equal(reopened.remaining(f.grant.grant_id).call_count, 0)
    assert.equal(reopened.outbox().length, 2)
    assert.throws(() => reopened.consume({ grant_id: f.grant.grant_id, call_id: 'call:abi-2', dataset_manifest_hash: f.grant.dataset_manifest_hash, retained_task_family_hash: f.grant.retained_task_family_hash, boundary: 'synthetic', endpoint: f.grant.endpoint, model: f.grant.model, retention: f.grant.retention, reserve, now: NOW + 2 }), { code: 'EVALUATION_CALL_REPLAY' })
    await assert.rejects(runEvaluationWithAbi({ grant: f.grant, template: f.template, evidenceRefs: { question: { revision_id: 'rev:task-1' }, evidence: { revision_id: 'rev:task-1', content: 'attacker bytes' } }, loadEvidence: f.loadEvidence, ledger: reopened, reserve, now: NOW + 2, call_id: 'call:raw', invoke }), { code: 'PAYLOAD_ABI_RAW_BYTES_FORBIDDEN' })
    await assert.rejects(runEvaluationWithAbi({ grant: f.grant, template: f.template, evidenceRefs: { question: { revision_id: 'rev:not-allowed' }, evidence: { revision_id: 'rev:not-allowed' } }, loadEvidence: f.loadEvidence, ledger: reopened, reserve, now: NOW + 2, call_id: 'call:lineage', invoke }), { code: 'PAYLOAD_ABI_LINEAGE_FORBIDDEN' })
    assert.equal(reopened.outbox().length, 2)
    assert.equal(calls.some(call => JSON.stringify(call).includes('attacker bytes')), false)
    await reopened.close()
  } finally { db.close() }
})

test('committed evaluation reservations survive restart without double charge and reconcile once', async () => {
  const f = fixture(), db = openSqlite(':memory:')
  const ledger = new PersistentEvaluationLedger({ database: db, writerId: 'writer:crash' })
  try {
    ledger.issue(f.grant)
    ledger.consume({ grant_id: f.grant.grant_id, call_id: 'call:crash', dataset_manifest_hash: f.grant.dataset_manifest_hash, retained_task_family_hash: f.grant.retained_task_family_hash, boundary: 'synthetic', endpoint: f.grant.endpoint, model: f.grant.model, retention: f.grant.retention, reserve, now: NOW })
    await ledger.close()
    const reopened = new PersistentEvaluationLedger({ database: db, writerId: 'writer:crash-restart' })
    assert.equal(reopened.remaining(f.grant.grant_id).call_count, 1)
    assert.equal(reopened.outbox()[0].status, 'committed')
    assert.equal(reopened.reconcile({ grant_id: f.grant.grant_id, call_id: 'call:crash', status: 'unknown' }).status, 'unknown')
    assert.equal(reopened.reconcile({ grant_id: f.grant.grant_id, call_id: 'call:crash', status: 'succeeded', actual: reserve }).status, 'succeeded')
    assert.throws(() => reopened.consume({ grant_id: f.grant.grant_id, call_id: 'call:crash', dataset_manifest_hash: f.grant.dataset_manifest_hash, retained_task_family_hash: f.grant.retained_task_family_hash, boundary: 'synthetic', endpoint: f.grant.endpoint, model: f.grant.model, retention: f.grant.retention, reserve, now: NOW + 1 }), { code: 'EVALUATION_CALL_REPLAY' })
    assert.throws(() => reopened.reconcile({ grant_id: f.grant.grant_id, call_id: 'call:crash', status: 'failed' }), { code: 'EVALUATION_CALL_TERMINAL' })
    await reopened.close()
  } finally { db.close() }
})
