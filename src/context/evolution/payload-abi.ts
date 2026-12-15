import { createHash } from 'node:crypto'
import { assertCondition, clone, hash, oneOf, sha256Canonical, snapshot, text, uint } from './common.ts'
import { DATA_BOUNDARIES, type DataBoundary, type EvaluationGrant, type EvaluationUsage, type EvaluationLedgerPort } from './evaluation.ts'

export interface PayloadEvidenceRef { revision_id: string, blob_hash?: string }
export interface PayloadTemplateField { name: string, semantic_class: 'question' | 'evidence' | 'instruction' | 'context' }
export interface PayloadAbiTemplate {
  schema_version: 'payload-abi/v1'
  template_id: string
  dataset_manifest_hash: string
  retained_task_family_hash: string
  boundary: DataBoundary
  hidden_excluded: boolean
  endpoint: EvaluationGrant['endpoint']
  model: string
  retention: EvaluationGrant['retention']
  fields: PayloadTemplateField[]
  system: string
  user: string
  allowed_revision_ids: string[]
  max_bytes: number
  template_hash: string
}
export interface LoadedEvidence { revisionId?: string, content: string, sha256: string }
export type EvidenceLoader = (ref: PayloadEvidenceRef, field: PayloadTemplateField) => LoadedEvidence | Promise<LoadedEvidence>

const RAW_KEYS = new Set(['content', 'text', 'bytes', 'data', 'raw', 'base64'])
function fail(code: string, message: string): never { throw Object.assign(new Error(message), { code }) }
function validRef(value: unknown): PayloadEvidenceRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('PAYLOAD_ABI_REFERENCE_REQUIRED', 'Only EvidenceRef values are accepted')
  const ref = value as Record<string, unknown>
  for (const key of Object.keys(ref)) if (!['revision_id', 'blob_hash'].includes(key) || RAW_KEYS.has(key)) fail('PAYLOAD_ABI_RAW_BYTES_FORBIDDEN', 'Raw candidate bytes are not accepted')
  if (typeof ref.revision_id !== 'string' || !ref.revision_id.trim()) fail('PAYLOAD_ABI_REFERENCE_REQUIRED', 'revision_id is required')
  if (ref.blob_hash !== undefined) hash(ref.blob_hash, 'blob_hash')
  return { revision_id: ref.revision_id, ...(typeof ref.blob_hash === 'string' ? { blob_hash: ref.blob_hash } : {}) }
}
function templatePlaceholders(system: string, user: string): string[] {
  return [...(system + user).matchAll(/\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g)].map(match => match[1])
}
export function sealPayloadAbiTemplate(input: Omit<PayloadAbiTemplate, 'schema_version' | 'template_hash'>): PayloadAbiTemplate {
  const body = { schema_version: 'payload-abi/v1' as const, ...clone(input) }
  text(body.template_id, 'template_id')
  hash(body.dataset_manifest_hash, 'dataset_manifest_hash')
  hash(body.retained_task_family_hash, 'retained_task_family_hash')
  oneOf(body.boundary, DATA_BOUNDARIES, 'boundary')
  assertCondition(typeof body.hidden_excluded === 'boolean', 'HIDDEN_BOUNDARY_INVALID', 'hidden_excluded must be explicit')
  assertCondition(Array.isArray(body.fields) && body.fields.length > 0 && body.fields.length <= 8, 'PAYLOAD_ABI_FIELDS_INVALID', 'One to eight fields are required')
  const names = new Set<string>()
  for (const field of body.fields) {
    text(field.name, 'field.name')
    oneOf(field.semantic_class, ['question', 'evidence', 'instruction', 'context'] as const, 'field.semantic_class')
    assertCondition(!names.has(field.name), 'PAYLOAD_ABI_FIELDS_INVALID', 'Field names must be unique')
    names.add(field.name)
  }
  assertCondition(typeof body.system === 'string' && typeof body.user === 'string' && body.user.trim().length > 0, 'PAYLOAD_ABI_TEMPLATE_INVALID', 'A user template is required')
  assertCondition(Buffer.byteLength(body.system) <= 8192 && Buffer.byteLength(body.user) <= 8192, 'PAYLOAD_ABI_TEMPLATE_INVALID', 'Template text is too large')
  for (const name of templatePlaceholders(body.system, body.user)) assertCondition(names.has(name), 'PAYLOAD_ABI_TEMPLATE_INVALID', 'Template placeholder is not declared')
  assertCondition(Array.isArray(body.allowed_revision_ids) && body.allowed_revision_ids.length > 0 && body.allowed_revision_ids.length <= 128, 'PAYLOAD_ABI_LINEAGE_FORBIDDEN', 'An evidence allowlist is required')
  assertCondition(new Set(body.allowed_revision_ids).size === body.allowed_revision_ids.length, 'PAYLOAD_ABI_LINEAGE_FORBIDDEN', 'Evidence allowlist ids must be unique')
  for (const id of body.allowed_revision_ids) text(id, 'allowed_revision_ids')
  uint(body.max_bytes, 'max_bytes', 1)
  assertCondition(body.max_bytes <= 1_000_000, 'PAYLOAD_ABI_BUDGET_EXCEEDED', 'Payload byte limit is too large')
  text(body.model, 'model')
  oneOf(body.retention, ['none', 'zero-retention', 'ephemeral', 'persistent-local'] as const, 'retention')
  return snapshot({ ...body, template_hash: sha256Canonical(body) })
}
function verifyTemplate(template: PayloadAbiTemplate): void {
  const { template_hash, ...body } = template
  assertCondition(template_hash === sha256Canonical(body), 'PAYLOAD_ABI_HASH_MISMATCH', 'Payload template hash mismatch')
}
function utf8Truncate(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value
  let output = ''
  for (const character of value) {
    if (Buffer.byteLength(output + character) > maxBytes) break
    output += character
  }
  return output
}
export async function renderPayload(input: { template: PayloadAbiTemplate, evidenceRefs: Record<string, PayloadEvidenceRef | PayloadEvidenceRef[]>, loadEvidence: EvidenceLoader }) {
  verifyTemplate(input.template)
  const refs = input.evidenceRefs
  assertCondition(refs && typeof refs === 'object' && !Array.isArray(refs), 'PAYLOAD_ABI_REFERENCE_REQUIRED', 'EvidenceRef map is required')
  const fieldNames = new Set(input.template.fields.map(field => field.name))
  for (const key of Object.keys(refs)) assertCondition(fieldNames.has(key), 'PAYLOAD_ABI_FIELDS_INVALID', 'EvidenceRef field is not declared')
  const evidenceRefs: Array<{ field: string, refs: PayloadEvidenceRef[] }> = []
  const values = new Map<string, string>()
  for (const field of input.template.fields) {
    const raw = refs[field.name]
    const list = (Array.isArray(raw) ? raw : [raw]).map(validRef)
    assertCondition(list.length > 0 && list.length <= 8, 'PAYLOAD_ABI_REFERENCE_REQUIRED', 'One to eight references are required per field')
    const contents: string[] = []
    for (const ref of list) {
      assertCondition(input.template.allowed_revision_ids.includes(ref.revision_id), 'PAYLOAD_ABI_LINEAGE_FORBIDDEN', 'Evidence revision is not in the allowlist')
      const loaded = await input.loadEvidence(ref, field)
      assertCondition(loaded && typeof loaded.content === 'string' && typeof loaded.sha256 === 'string', 'PAYLOAD_ABI_EVIDENCE_INVALID', 'Trusted evidence loader returned invalid content')
      if (loaded.revisionId !== undefined) assertCondition(loaded.revisionId === ref.revision_id, 'PAYLOAD_ABI_LINEAGE_FORBIDDEN', 'Loaded evidence revision differs from the reference')
      const computed = 'sha256:' + createHash('sha256').update(loaded.content, 'utf8').digest('hex')
      assertCondition(computed === loaded.sha256, 'PAYLOAD_ABI_HASH_MISMATCH', 'Loaded evidence hash does not match its content')
      if (ref.blob_hash !== undefined) assertCondition(ref.blob_hash === computed, 'PAYLOAD_ABI_HASH_MISMATCH', 'EvidenceRef blob hash differs from the loaded evidence')
      contents.push(loaded.content.normalize('NFKC').replace(/\r\n?/gu, '\n'))
    }
    values.set(field.name, contents.join('\n\n'))
    evidenceRefs.push({ field: field.name, refs: list })
  }
  const substitute = (text: string) => text.replace(/\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/gu, (_match, name) => utf8Truncate(values.get(name) ?? '', input.template.max_bytes))
  const messages = [
    ...(input.template.system ? [{ role: 'system', content: substitute(input.template.system) }] : []),
    { role: 'user', content: substitute(input.template.user) },
  ]
  const bytes = messages.reduce((sum, message) => sum + Buffer.byteLength(message.content), 0)
  assertCondition(bytes <= input.template.max_bytes, 'PAYLOAD_ABI_BUDGET_EXCEEDED', 'Rendered payload exceeds the template byte budget')
  return { messages, evidenceRefs, payloadDigest: sha256Canonical({ template_hash: input.template.template_hash, model: input.template.model, messages, evidence_refs: evidenceRefs }) }
}

export async function runEvaluationWithAbi(input: {
  grant: EvaluationGrant
  template: PayloadAbiTemplate
  evidenceRefs: Record<string, PayloadEvidenceRef | PayloadEvidenceRef[]>
  loadEvidence: EvidenceLoader
  ledger: EvaluationLedgerPort
  reserve: EvaluationUsage
  now: number
  call_id: string
  invoke: (payload: { model: string, endpoint: EvaluationGrant['endpoint'], messages: Array<{ role: string, content: string }>, payloadDigest: string, templateHash: string, evidenceRefs: unknown }) => Promise<{ result?: unknown, usage: EvaluationUsage }> | { result?: unknown, usage: EvaluationUsage }
}) {
  const { grant, template } = input
  assertCondition(grant.dataset_manifest_hash === template.dataset_manifest_hash && grant.retained_task_family_hash === template.retained_task_family_hash && grant.boundary === template.boundary && grant.hidden_excluded === template.hidden_excluded && grant.model === template.model && grant.retention === template.retention && sha256Canonical(grant.endpoint) === sha256Canonical(template.endpoint), 'GRANT_BINDING_MISMATCH', 'Payload template does not match the EvaluationGrant')
  const rendered = await renderPayload({ template, evidenceRefs: input.evidenceRefs, loadEvidence: input.loadEvidence })
  const receipt = input.ledger.consume({ grant_id: grant.grant_id, call_id: input.call_id, dataset_manifest_hash: grant.dataset_manifest_hash, retained_task_family_hash: grant.retained_task_family_hash, boundary: grant.boundary, endpoint: grant.endpoint, model: grant.model, retention: grant.retention, reserve: input.reserve, now: input.now })
  try {
    const result = await input.invoke({ model: grant.model, endpoint: grant.endpoint, messages: rendered.messages, payloadDigest: rendered.payloadDigest, templateHash: template.template_hash, evidenceRefs: rendered.evidenceRefs })
    const settled = input.ledger.reconcile({ grant_id: grant.grant_id, call_id: input.call_id, status: 'succeeded', actual: result.usage })
    return { result: result.result, usage: result.usage, receipt: settled, payloadDigest: rendered.payloadDigest }
  } catch (error) {
    input.ledger.reconcile({ grant_id: grant.grant_id, call_id: input.call_id, status: (error as { code?: unknown })?.code === 'EVALUATION_OUTCOME_UNKNOWN' ? 'unknown' : 'failed' })
    throw error
  }
}
