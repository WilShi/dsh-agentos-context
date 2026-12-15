import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { ContextError } from '../errors.js'
import { assertSqliteLocation } from '../storage-policy.ts'
import { anchorSetHash, retainedTaskFamilyHash, sealEvaluationDataset, verifyEvaluationDataset, type EvaluationDataset } from './evaluation.ts'
import { sha256Canonical } from './common.ts'
import { RSI_GENERATIONS, type RsiBudget, type RsiPairPreRegistration } from './rsi.ts'

class HiddenEvaluationError extends ContextError {
  constructor(code: string, message: string) {
    super('INVALID_INPUT')
    this.name = 'HiddenEvaluationError'
    this.message = message
    Object.defineProperty(this, 'code', { value: code, enumerable: true, configurable: true })
  }
}
function fail(code: string, message: string): never { throw new HiddenEvaluationError(code, message) }
function keyFromSecret(secret: string | Uint8Array): Buffer {
  const encoded = typeof secret === 'string' ? Buffer.from(secret, 'base64url') : Buffer.from(secret)
  const utf8 = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : encoded
  const key = encoded.length === 32 ? encoded : utf8
  if (key.length !== 32) fail('HIDDEN_KEY_INVALID', 'Hidden evaluation requires a 32-byte local key')
  return key
}
function digest(value: string | Uint8Array): string { return 'sha256:' + createHash('sha256').update(value).digest('hex') }

export interface HiddenTaskRecord {
  task_id: string
  question: string
  expected_answer: string
  evidence: Array<{ id: string, content: string }>
}
export interface HiddenFamilyInput { family_id: string, tasks: HiddenTaskRecord[] }
export interface HiddenPackageInput {
  directory: string
  secret: string | Uint8Array
  datasetId: string
  version?: number
  families: HiddenFamilyInput[]
  anchor: HiddenTaskRecord[]
}
function validateTasks(tasks: HiddenTaskRecord[], ids: Set<string>): void {
  if (!Array.isArray(tasks) || tasks.length === 0) fail('HIDDEN_DATASET_INVALID', 'Every hidden family needs tasks')
  for (const task of tasks) {
    if (!task.task_id || ids.has(task.task_id) || !task.question?.trim() || !task.expected_answer?.trim() || !Array.isArray(task.evidence) || task.evidence.length === 0) fail('HIDDEN_DATASET_INVALID', 'Hidden task identity, answer and evidence are required')
    ids.add(task.task_id)
    for (const evidence of task.evidence) if (!evidence.id || typeof evidence.content !== 'string' || !evidence.content.trim()) fail('HIDDEN_DATASET_INVALID', 'Hidden evidence content is required')
  }
}
function encrypt(secret: string | Uint8Array, records: HiddenTaskRecord[]) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', keyFromSecret(secret), iv)
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(records), 'utf8'), cipher.final()]).toString('base64url')
  const body = { algorithm: 'aes-256-gcm', iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), ciphertext }
  return { ...body, ciphertext_sha256: digest(JSON.stringify(body)) }
}
function decrypt(secret: string | Uint8Array, encrypted: { iv: string, tag: string, ciphertext: string }): HiddenTaskRecord[] {
  const decipher = createDecipheriv('aes-256-gcm', keyFromSecret(secret), Buffer.from(encrypted.iv, 'base64url'))
  decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64url'))
  try { return JSON.parse(Buffer.concat([decipher.update(Buffer.from(encrypted.ciphertext, 'base64url')), decipher.final()]).toString('utf8')) }
  catch { fail('HIDDEN_PACKAGE_DECRYPT_FAILED', 'Hidden evidence package authentication failed') }
}

export async function writeHiddenEvaluationPackage(input: HiddenPackageInput) {
  const ids = new Set<string>(), records: HiddenTaskRecord[] = []
  for (const family of input.families) { validateTasks(family.tasks, ids); records.push(...family.tasks) }
  validateTasks(input.anchor, ids); records.push(...input.anchor)
  const dataset = sealEvaluationDataset({
    dataset_id: input.datasetId, version: input.version ?? 1,
    retained_task_families: input.families.map(family => ({ family_id: family.family_id, boundary: 'hidden', tasks: family.tasks.map(task => ({ task_id: task.task_id, payload: { evidence_ref: task.task_id } })) })),
    anchor_set: { anchor_id: 'anchor:hidden', boundary: 'hidden', tasks: input.anchor.map(task => ({ task_id: task.task_id, payload: { evidence_ref: task.task_id } })) },
  })
  assertSqliteLocation(path.join(input.directory, 'hidden-evidence.enc'), { kind: 'sqlite' })
  await mkdir(input.directory, { recursive: true, mode: 0o700 })
  const encrypted = encrypt(input.secret, records)
  const manifest = {
    schema_version: 'hidden-evaluation-package/v1', dataset,
    encryption: { algorithm: 'aes-256-gcm', key_id: 'hidden-set-local-v1', ciphertext_sha256: encrypted.ciphertext_sha256 },
    package_hash: sha256Canonical({ dataset, records }),
  }
  await writeFile(path.join(input.directory, 'hidden-evidence.enc'), JSON.stringify(encrypted), { mode: 0o600 })
  await writeFile(path.join(input.directory, 'dataset.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 })
  return { dataset, manifest, records: records.length }
}

export async function loadHiddenEvaluationPackage(input: { directory: string, secret: string | Uint8Array }) {
  const manifest = JSON.parse(await readFile(path.join(input.directory, 'dataset.json'), 'utf8'))
  const dataset = manifest.dataset as EvaluationDataset
  verifyEvaluationDataset(dataset)
  const encrypted = JSON.parse(await readFile(path.join(input.directory, 'hidden-evidence.enc'), 'utf8'))
  if (digest(JSON.stringify({ algorithm: encrypted.algorithm, iv: encrypted.iv, tag: encrypted.tag, ciphertext: encrypted.ciphertext })) !== manifest.encryption.ciphertext_sha256) fail('HIDDEN_PACKAGE_HASH_MISMATCH', 'Hidden evidence package hash mismatch')
  const records = decrypt(input.secret, encrypted)
  if (sha256Canonical({ dataset, records }) !== manifest.package_hash) fail('HIDDEN_PACKAGE_HASH_MISMATCH', 'Hidden evidence package payload hash mismatch')
  const ids = new Set(records.map(record => record.task_id))
  const expected = [...dataset.manifest.retained_task_families.flatMap(family => family.tasks), ...dataset.manifest.anchor_set.tasks].map(task => task.task_id)
  if (ids.size !== records.length || ids.size !== expected.length || expected.some(id => !ids.has(id))) fail('HIDDEN_PACKAGE_HASH_MISMATCH', 'Hidden evidence task identities do not match the dataset')
  return { dataset, manifest, records: Object.fromEntries(records.map(record => [record.task_id, record])) as Record<string, HiddenTaskRecord> }
}

export function createHiddenRsiPairs(dataset: EvaluationDataset, options: { maxBudget?: RsiBudget } = {}): RsiPairPreRegistration[] {
  const families = dataset.manifest.retained_task_families
  if (families.length < 3) fail('RSI_CHAIN_TOO_SHORT', 'At least three hidden retained families are required')
  const budget = options.maxBudget ?? { token_count: 10000, compute_ms: 10000, wall_clock_ms: 60000, cost_micros: 100000, human_review_count: 1 }
  return families.slice(0, 3).map((family, index) => ({
    pair_id: 'pair:hidden-' + (index + 1), parent: RSI_GENERATIONS[index] as 'RSI-G0' | 'RSI-G1' | 'RSI-G2', child: RSI_GENERATIONS[index + 1] as 'RSI-G1' | 'RSI-G2' | 'RSI-G3',
    dataset_manifest_hash: dataset.dataset_manifest_hash, retained_task_family_hash: retainedTaskFamilyHash(family), anchor_set_hash: anchorSetHash(dataset.manifest.anchor_set),
    seeds: [11 + index * 2, 22 + index * 2], repeats: 2, minimum_effect: 0.1, confidence_level: 0.95, multiple_comparison: 'holm', futility_bound: 0.02, max_budget: budget,
  }))
}
