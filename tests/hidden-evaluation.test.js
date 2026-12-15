import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeHiddenEvaluationPackage, loadHiddenEvaluationPackage, createHiddenRsiPairs } from '../src/context/evolution/hidden-evaluation.ts'
import { signRsiPreRegistration, verifyRsiPreRegistration, AppendOnlyRsiRegistry } from '../src/context/evolution/rsi.ts'
import { sealEvaluationGrant, retainedTaskFamilyHash } from '../src/context/evolution/evaluation.ts'
import { sealPayloadAbiTemplate, runEvaluationWithAbi } from '../src/context/evolution/payload-abi.ts'

const NOW = 1_800_000_000_000
const secret = Buffer.alloc(32, 23)
function keys() { const pair = generateKeyPairSync('ed25519'); return { publicKey: pair.publicKey.export({ format: 'jwk' }).x, privateKey: pair.privateKey.export({ format: 'jwk' }).d } }
function task(id, answer, evidence) { return { task_id: id, question: 'What is the hidden answer?', expected_answer: answer, evidence: [{ id: id + ':e1', content: evidence }] } }
function input(dir) {
  return { directory: dir, secret, datasetId: 'dataset:hidden-local', families: [
    { family_id: 'family:hidden-1', tasks: [task('task:hidden-1', 'hidden-answer-green', 'hidden evidence green one')] },
    { family_id: 'family:hidden-2', tasks: [task('task:hidden-2', 'hidden-answer-blue', 'hidden evidence blue two')] },
    { family_id: 'family:hidden-3', tasks: [task('task:hidden-3', 'hidden-answer-42', 'hidden evidence number three')] },
  ], anchor: [task('anchor:hidden-1', 'hidden-answer-green', 'hidden evidence green one')] }
}

test('hidden evidence stays encrypted locally and RSI preregistration is signed and append-only', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-hidden-package-'))
  try {
    const created = await writeHiddenEvaluationPackage(input(dir))
    const rawManifest = readFileSync(path.join(dir, 'dataset.json'), 'utf8'), rawEncrypted = readFileSync(path.join(dir, 'hidden-evidence.enc'), 'utf8')
    assert.equal(rawManifest.includes('hidden-answer-green'), false)
    assert.equal(rawManifest.includes('hidden evidence green one'), false)
    assert.equal(rawEncrypted.includes('hidden-answer-green'), false)
    const loaded = await loadHiddenEvaluationPackage({ directory: dir, secret })
    assert.equal(loaded.records['task:hidden-1'].expected_answer, 'hidden-answer-green')
    const pairs = createHiddenRsiPairs(created.dataset)
    assert.equal(pairs.length, 3)
    const control = keys()
    const registration = signRsiPreRegistration({ protocol_id: 'rsi:hidden-local', version: 1, anchor_set_hash: createHiddenRsiPairs(created.dataset)[0].anchor_set_hash, signer_id: 'control', pairs }, NOW, control)
    verifyRsiPreRegistration(registration, { signers: { control: control.publicKey }, now: NOW + 1000 })
    const registry = new AppendOnlyRsiRegistry({ signers: { control: control.publicKey }, now: () => NOW + 1000 })
    registry.append(registration)
    assert.equal(registry.get('rsi:hidden-local', 1, registration.registration_hash).registration_hash, registration.registration_hash)
    assert.throws(() => registry.append(registration), { code: 'RSI_REGISTRATION_REPLAY' })
    const tampered = { ...registration, pairs: registration.pairs.map((pair, index) => index === 0 ? { ...pair, futility_bound: 0.09 } : pair) }
    assert.throws(() => verifyRsiPreRegistration(tampered, { signers: { control: control.publicKey }, now: NOW + 1000 }), { code: 'RSI_REGISTRATION_HASH_MISMATCH' })
    assert.throws(() => sealEvaluationGrant({ grant_id: 'eval:hidden-saas', dataset_manifest_hash: created.dataset.dataset_manifest_hash, retained_task_family_hash: pairs[0].retained_task_family_hash, boundary: 'hidden', hidden_excluded: false, endpoint: { kind: 'saas', uri: 'https://example.invalid' }, model: 'remote', retention: 'zero-retention', budget: { call_count: 1, token_count: 10, cost_micros: 10, wall_clock_ms: 10 }, not_after: NOW + 1000, nonce: 'nonce:hidden-saas' }), { code: 'HIDDEN_SET_EGRESS_FORBIDDEN' })
    const cloud = path.join(dir, 'Dropbox')
    mkdirSync(cloud, { recursive: true })
    await assert.rejects(writeHiddenEvaluationPackage(input(cloud)), { code: 'CLOUD_SQLITE_FORBIDDEN' })
    assert.equal(existsSync(path.join(cloud, 'dataset.json')), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('hidden package tampering is rejected and local ABI can evaluate without SaaS', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-hidden-abi-'))
  try {
    const created = await writeHiddenEvaluationPackage(input(dir))
    const encryptedPath = path.join(dir, 'hidden-evidence.enc')
    const encrypted = JSON.parse(readFileSync(encryptedPath, 'utf8'))
    encrypted.ciphertext = encrypted.ciphertext.slice(0, -1) + (encrypted.ciphertext.endsWith('a') ? 'b' : 'a')
    writeFileSync(encryptedPath, JSON.stringify(encrypted))
    await assert.rejects(loadHiddenEvaluationPackage({ directory: dir, secret }), { code: 'HIDDEN_PACKAGE_HASH_MISMATCH' })
    const validDir = path.join(dir, 'valid')
    const valid = await writeHiddenEvaluationPackage(input(validDir))
    const loaded = await loadHiddenEvaluationPackage({ directory: validDir, secret })
    const familyHash = retainedTaskFamilyHash(valid.manifest.dataset.manifest.retained_task_families[0])
    const template = sealPayloadAbiTemplate({ template_id: 'template:hidden', dataset_manifest_hash: valid.dataset.dataset_manifest_hash, retained_task_family_hash: familyHash, boundary: 'hidden', hidden_excluded: false, endpoint: { kind: 'local', uri: '' }, model: 'local-hidden', retention: 'persistent-local', fields: [{ name: 'question', semantic_class: 'question' }, { name: 'evidence', semantic_class: 'evidence' }], system: 'Answer only from hidden local evidence.', user: '{{question}}\n{{evidence}}', allowed_revision_ids: ['task:hidden-1', 'task:hidden-2', 'task:hidden-3', 'anchor:hidden-1'], max_bytes: 4096 })
    const grant = sealEvaluationGrant({ grant_id: 'eval:hidden-local', dataset_manifest_hash: valid.dataset.dataset_manifest_hash, retained_task_family_hash: familyHash, boundary: 'hidden', hidden_excluded: false, endpoint: { kind: 'local', uri: '' }, model: 'local-hidden', retention: 'persistent-local', budget: { call_count: 1, token_count: 100, cost_micros: 100, wall_clock_ms: 100 }, not_after: NOW + 1000, nonce: 'nonce:hidden-local' })
    const ledger = { consume: () => ({ call_id: 'call:hidden', grant_id: grant.grant_id, outbox_id: 'outbox:hidden', binding_digest: 'binding', reserved: { token_count: 10, cost_micros: 10, wall_clock_ms: 10 }, consumed_at: NOW, status: 'committed' }), reconcile: () => ({ call_id: 'call:hidden', grant_id: grant.grant_id, outbox_id: 'outbox:hidden', binding_digest: 'binding', reserved: { token_count: 10, cost_micros: 10, wall_clock_ms: 10 }, consumed_at: NOW, status: 'succeeded' }) }
    let networkCalls = 0
    const result = await runEvaluationWithAbi({ grant, template, evidenceRefs: { question: { revision_id: 'task:hidden-1' }, evidence: { revision_id: 'task:hidden-1' } }, loadEvidence: async ref => { const record = loaded.records[ref.revision_id]; const content = record.evidence.map(item => item.content).join('\n'); return { revisionId: ref.revision_id, content, sha256: 'sha256:' + createHash('sha256').update(content).digest('hex') } }, ledger, reserve: { token_count: 10, cost_micros: 10, wall_clock_ms: 10 }, now: NOW, call_id: 'call:hidden', invoke: async payload => { networkCalls++; return { result: payload.messages.at(-1).content, usage: { token_count: 10, cost_micros: 10, wall_clock_ms: 10 } } } })
    assert.match(result.result, /hidden evidence green one/u)
    assert.equal(networkCalls, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})