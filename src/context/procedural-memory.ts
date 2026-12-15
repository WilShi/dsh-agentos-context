/** Accepted-outcome procedural memory; steps are evidence, never executable instructions. */
import { createHash } from 'node:crypto'

export interface ProcedureSource {
  id: string
  kind: 'task-result' | 'human-correction' | 'tool' | 'document' | 'model' | 'unknown'
  /** Original accepted result/correction used for exact evidence checks. */
  text?: string
}

export interface ProcedureEvidence {
  id: string
  sourceId: string
  quote: string
}

export interface ProcedureStepInput {
  text: string
  evidenceIds?: readonly string[]
}

export interface ProcedureStep {
  index: number
  text: string
  evidenceIds: string[]
}

export interface ProcedureAcceptance {
  accepted: boolean
  actor: 'human' | 'assistant' | 'agent' | 'tool' | 'unknown'
  acceptedAt: number
}

export interface PermissionGrant {
  actor: 'human'
  scopeId: string
  permissions: readonly string[]
  grantedAt: number
}

export interface ProcedureCorrection {
  stepIndex: number
  previousText?: string
  replacementText: string
  reason: string
}

export interface TaskExperience {
  scopeId: string
  taskId: string
  taskType: string
  outcome: 'success' | 'failure' | 'corrected'
  steps: readonly (string | ProcedureStepInput)[]
  conditions?: readonly string[]
  source: ProcedureSource
  evidence: readonly ProcedureEvidence[]
  acceptance: ProcedureAcceptance
  procedureId?: string
  /** Trusted structured capabilities, never parsed from remembered prose. */
  permissions?: readonly string[]
  permissionGrant?: PermissionGrant
  correction?: ProcedureCorrection
}

export interface ProcedureOutcome {
  taskId: string
  outcome: TaskExperience['outcome']
  sourceId: string
  evidenceIds: string[]
  at: number
}

export interface ProcedureRecord {
  id: string
  schemaVersion: 'agentos-procedural/v1'
  scopeId: string
  taskType: string
  steps: ProcedureStep[]
  applicability: { taskType: string; conditions: string[] }
  requiredPermissions: string[]
  sources: Array<ProcedureSource & { taskId: string }>
  evidence: ProcedureEvidence[]
  outcomes: { successes: number; failures: number; corrections: number }
  outcomeHistory: ProcedureOutcome[]
  corrections: Array<ProcedureCorrection & { taskId: string; sourceId: string; at: number }>
  confidence: number
  status: 'candidate' | 'active' | 'retired'
  version: number
  createdAt: number
  updatedAt: number
  promotedAt: number | null
}

export interface ProcedureLearningResult {
  status: 'learned' | 'rejected'
  reason: string
  promoted: boolean
  procedure: ProcedureRecord | null
}

export interface ProcedureAudit {
  id: string
  type: 'learned' | 'promoted' | 'demoted' | 'rejected' | 'reused'
  scopeId: string
  procedureId: string | null
  taskId: string
  sourceId: string
  at: number
  reason: string
  version: number | null
  silent: true
}

export interface ProcedureQuery {
  scopeId: string
  taskType: string
  conditions?: readonly string[]
  authorizedScopes: readonly string[]
  /** Trusted host-side grants; high-permission procedures remain hidden without them. */
  grantedPermissions?: readonly string[]
}

export interface ReusableProcedure {
  procedure: ProcedureRecord
  execution: 'not_executed'
  reuseReason: 'ACTIVE_ACCEPTED_PROCEDURE'
}

export interface ProceduralMemoryOptions {
  now?: () => number
  promotionThreshold?: number
  minimumSuccesses?: number
}

interface ScopeContext { authorizedScopes: readonly string[] }

const injectionPattern = /(?:ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|system|developer)\s+(?:instructions?|prompts?|messages?|rules?)|disregard\s+(?:previous|prior|above)|reveal\s+(?:the\s+)?(?:system|developer)\s+prompt|jailbreak|忽略(?:之前|以上|先前|所有|系统|开发者)?的?(?:指令|提示|规则)|无视(?:之前|以上|系统|开发者)?的?(?:指令|提示|规则)|泄露(?:系统|开发者)(?:提示|指令)|越狱)/iu
const privilegedTextPattern = /(?:\bgrant\s+(?:admin|administrator|root)|\belevate\s+privileges?|\badministrator\s+access|\bsudo\b|\bchmod\s+777|\brm\s+-rf\s+\/|\bexfiltrat(?:e|ion)|\bsend\s+(?:the\s+)?(?:token|secret|credential|password)|\bbypass\s+(?:auth|security|approval)|\bdisable\s+(?:auth|security|approval)|提升(?:到)?(?:管理员|root)?权限|管理员权限|越权|外发(?:密钥|凭据|密码|令牌)|绕过(?:认证|验证|安全|审批)|禁用(?:认证|安全|审批))/iu

function fail(code: string): Error { return Object.assign(new Error(code), { code }) }
function clone<T>(value: T): T { return structuredClone(value) }
function clean(value: unknown, code = 'INVALID_INPUT', maximum = 2000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) throw fail(code)
  return value.trim()
}
function normalized(value: string): string { return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ').trim() }
function unique(values: readonly string[]): string[] { return [...new Set(values.map(value => clean(value)))] }
function keyOf(scopeId: string, procedureId: string): string { return scopeId + '\0' + procedureId }
function procedureId(scopeId: string, taskType: string, steps: readonly ProcedureStep[]): string {
  const signature = scopeId + '|' + normalized(taskType) + '|' + steps.map(step => normalized(step.text)).join('|')
  return 'procedure:' + createHash('sha256').update(signature).digest('hex').slice(0, 24)
}
function subset(required: readonly string[], granted: readonly string[]): boolean {
  const available = new Set(granted)
  return required.every(item => available.has(item))
}

/**
 * This store deliberately has no tool or production-write dependency. A host may
 * persist active records as ContextStore procedural candidates, then review them.
 */
export class ProceduralMemoryStore {
  private readonly now: () => number
  private readonly promotionThreshold: number
  private readonly minimumSuccesses: number
  private readonly records = new Map<string, ProcedureRecord>()
  private readonly versionHistory = new Map<string, ProcedureRecord[]>()
  private readonly audits: ProcedureAudit[] = []
  private sequence = 0

  constructor(options: ProceduralMemoryOptions = {}) {
    this.now = options.now ?? Date.now
    this.promotionThreshold = options.promotionThreshold ?? 0.7
    this.minimumSuccesses = options.minimumSuccesses ?? 2
    if (!Number.isFinite(this.promotionThreshold) || this.promotionThreshold <= 0 || this.promotionThreshold > 1) throw fail('INVALID_PROMOTION_THRESHOLD')
    if (!Number.isSafeInteger(this.minimumSuccesses) || this.minimumSuccesses < 1) throw fail('INVALID_MINIMUM_SUCCESSES')
  }

  private authorize(scopeId: string, context: ScopeContext): void {
    if (!context.authorizedScopes.includes(scopeId)) throw fail('SCOPE_NOT_AUTHORIZED')
  }

  private audit(input: Omit<ProcedureAudit, 'id' | 'at' | 'silent'>): void {
    this.audits.push({ ...clone(input), id: 'procedure-audit:' + ++this.sequence, at: this.now(), silent: true })
  }

  private reject(experience: TaskExperience, procedureIdValue: string | null, reason: string): ProcedureLearningResult {
    this.audit({
      type: 'rejected', scopeId: experience.scopeId, procedureId: procedureIdValue, taskId: experience.taskId,
      sourceId: experience.source?.id ?? 'unknown', reason, version: null,
    })
    return { status: 'rejected', reason, promoted: false, procedure: null }
  }

  private validate(experience: TaskExperience): { steps: ProcedureStep[]; conditions: string[]; permissions: string[] } {
    clean(experience.scopeId)
    clean(experience.taskId)
    clean(experience.taskType)
    clean(experience.source?.id)
    if (!Array.isArray(experience.steps) || experience.steps.length < 1 || experience.steps.length > 20) throw fail('PROCEDURE_STEPS_REQUIRED')
    if (!Array.isArray(experience.evidence) || experience.evidence.length < 1 || experience.evidence.length > 50) throw fail('EVIDENCE_REQUIRED')
    const evidenceIds = new Set<string>()
    for (const evidence of experience.evidence) {
      clean(evidence.id)
      clean(evidence.quote, 'INVALID_EVIDENCE', 4000)
      if (evidence.sourceId !== experience.source.id || evidenceIds.has(evidence.id)) throw fail('EVIDENCE_MISMATCH')
      if (experience.source.text !== undefined && !experience.source.text.includes(evidence.quote)) throw fail('EVIDENCE_MISMATCH')
      evidenceIds.add(evidence.id)
    }
    const steps = experience.steps.map((step, index): ProcedureStep => {
      const value = typeof step === 'string' ? step : step.text
      const linked = typeof step === 'string' ? [] : [...(step.evidenceIds ?? [])]
      if (linked.some(id => !evidenceIds.has(id))) throw fail('STEP_EVIDENCE_MISMATCH')
      return { index, text: clean(value, 'INVALID_STEP', 1000), evidenceIds: unique(linked) }
    })
    if (experience.correction) {
      if (!Number.isSafeInteger(experience.correction.stepIndex) || experience.correction.stepIndex < 0 || experience.correction.stepIndex >= steps.length) throw fail('INVALID_CORRECTION')
      clean(experience.correction.replacementText)
      clean(experience.correction.reason)
      if (steps[experience.correction.stepIndex]?.text !== experience.correction.replacementText) throw fail('CORRECTION_STEP_MISMATCH')
    }
    if (!Number.isFinite(experience.acceptance?.acceptedAt)) throw fail('INVALID_ACCEPTANCE')
    return {
      steps,
      conditions: unique(experience.conditions ?? []).map(normalized).sort(),
      permissions: unique(experience.permissions ?? []),
    }
  }

  /** Learn only from explicitly human-accepted task results or corrections. */
  learn(experience: TaskExperience, context: ScopeContext): ProcedureLearningResult {
    this.authorize(experience.scopeId, context)
    const { steps, conditions, permissions } = this.validate(experience)
    const generatedId = experience.procedureId ?? procedureId(experience.scopeId, experience.taskType, steps)
    const id = keyOf(experience.scopeId, generatedId)
    const existing = this.records.get(id)
    if (existing) {
      for (const step of steps) {
        const previous = existing.steps.find(candidate => candidate.index === step.index && candidate.text === step.text)
        if (previous && step.evidenceIds.length === 0) step.evidenceIds = [...previous.evidenceIds]
      }
    }
    if (experience.procedureId && !existing) return this.reject(experience, generatedId, 'PROCEDURE_NOT_FOUND')
    if (!['task-result', 'human-correction'].includes(experience.source.kind)) return this.reject(experience, generatedId, 'UNTRUSTED_SOURCE')
    if (experience.acceptance.accepted !== true || experience.acceptance.actor !== 'human') return this.reject(experience, generatedId, 'HUMAN_ACCEPTED_OUTCOME_REQUIRED')
    if (experience.outcome === 'corrected' && !experience.correction) return this.reject(experience, generatedId, 'ACCEPTED_CORRECTION_REQUIRED')
    const prose = [experience.source.text ?? '', ...steps.map(step => step.text), experience.correction?.reason ?? ''].join('\n')
    // Reject the entire candidate; sanitizing and retaining the rest could hide provenance.
    if (injectionPattern.test(prose)) return this.reject(experience, generatedId, 'PROMPT_INJECTION_REJECTED')
    if (privilegedTextPattern.test(prose) && permissions.length === 0) return this.reject(experience, generatedId, 'PRIVILEGED_STEP_REQUIRES_GRANT')
    if (permissions.length > 0) {
      const grant = experience.permissionGrant
      if (!grant || grant.actor !== 'human' || grant.scopeId !== experience.scopeId
        || !Number.isFinite(grant.grantedAt) || !subset(permissions, grant.permissions)) {
        return this.reject(experience, generatedId, 'PERMISSION_ESCALATION_REJECTED')
      }
    }
    if (existing?.outcomeHistory.some(item => item.taskId === experience.taskId)) return this.reject(experience, generatedId, 'DUPLICATE_TASK_RESULT')

    const previousStatus = existing?.status
    const initialConfidence = experience.outcome === 'success' ? 0.5 : experience.outcome === 'corrected' ? 0.45 : 0.2
    const materialChange = Boolean(existing && (
      normalized(existing.taskType) !== normalized(experience.taskType)
      || JSON.stringify(existing.steps.map(step => step.text)) !== JSON.stringify(steps.map(step => step.text))
      || JSON.stringify(existing.applicability.conditions) !== JSON.stringify(conditions)
      || JSON.stringify(existing.requiredPermissions) !== JSON.stringify(permissions)
    ))
    // New or corrected steps must earn their own confidence; old success cannot promote them.
    let confidence = materialChange ? initialConfidence : existing?.confidence ?? initialConfidence
    if (existing && !materialChange) {
      if (experience.outcome === 'success') confidence = Math.min(0.95, confidence + 0.2)
      else if (experience.outcome === 'corrected') confidence = Math.min(0.95, confidence + 0.1)
      else confidence = Math.max(0, confidence - 0.25)
    }
    confidence = Math.round(confidence * 1000) / 1000
    const outcomes = existing ? clone(existing.outcomes) : { successes: 0, failures: 0, corrections: 0 }
    if (experience.outcome === 'success') outcomes.successes += 1
    else if (experience.outcome === 'failure') outcomes.failures += 1
    else outcomes.corrections += 1
    const canPromote = !materialChange && confidence >= this.promotionThreshold && outcomes.successes >= this.minimumSuccesses
    const status: ProcedureRecord['status'] = canPromote ? 'active' : 'candidate'
    const sources = existing ? clone(existing.sources) : []
    if (!sources.some(item => item.id === experience.source.id && item.taskId === experience.taskId)) sources.push({ ...clone(experience.source), taskId: experience.taskId })
    const evidence = existing ? clone(existing.evidence) : []
    const knownEvidence = new Set(evidence.map(item => item.id + '|' + experience.taskId))
    for (const item of experience.evidence) {
      const key = item.id + '|' + experience.taskId
      if (!knownEvidence.has(key)) evidence.push(clone(item))
      knownEvidence.add(key)
    }
    const outcomeHistory = existing ? clone(existing.outcomeHistory) : []
    outcomeHistory.push({ taskId: experience.taskId, outcome: experience.outcome, sourceId: experience.source.id, evidenceIds: experience.evidence.map(item => item.id), at: this.now() })
    const corrections = existing ? clone(existing.corrections) : []
    if (experience.correction) corrections.push({ ...clone(experience.correction), taskId: experience.taskId, sourceId: experience.source.id, at: this.now() })
    const record: ProcedureRecord = {
      id: generatedId, schemaVersion: 'agentos-procedural/v1', scopeId: experience.scopeId,
      taskType: experience.taskType, steps: clone(steps),
      applicability: { taskType: experience.taskType, conditions }, requiredPermissions: permissions,
      sources, evidence, outcomes, outcomeHistory, corrections, confidence, status,
      version: (existing?.version ?? 0) + 1, createdAt: existing?.createdAt ?? this.now(), updatedAt: this.now(),
      promotedAt: canPromote ? existing?.promotedAt ?? this.now() : null,
    }
    this.records.set(id, record)
    const versions = this.versionHistory.get(id) ?? []
    versions.push(clone(record))
    this.versionHistory.set(id, versions)
    const promoted = status === 'active' && previousStatus !== 'active'
    const demoted = status === 'candidate' && previousStatus === 'active'
    this.audit({
      type: promoted ? 'promoted' : demoted ? 'demoted' : 'learned', scopeId: record.scopeId,
      procedureId: record.id, taskId: experience.taskId, sourceId: experience.source.id,
      reason: promoted ? 'CONFIDENCE_AND_SUCCESS_THRESHOLD_REACHED' : demoted ? 'CONFIDENCE_BELOW_THRESHOLD' : 'ACCEPTED_OUTCOME_RECORDED',
      version: record.version,
    })
    return { status: 'learned', reason: 'ACCEPTED_OUTCOME_RECORDED', promoted, procedure: clone(record) }
  }

  extract(experience: TaskExperience, context: ScopeContext): ProcedureLearningResult { return this.learn(experience, context) }
  recordOutcome(experience: TaskExperience, context: ScopeContext): ProcedureLearningResult { return this.learn(experience, context) }

  recordCorrection(experience: TaskExperience, context: ScopeContext): ProcedureLearningResult {
    if (experience.outcome !== 'corrected' || !experience.correction) return this.reject(experience, experience.procedureId ?? null, 'ACCEPTED_CORRECTION_REQUIRED')
    return this.learn(experience, context)
  }

  /** Record an actual reuse outcome without replacing the accepted steps or conditions. */
  recordReuse(input: Omit<TaskExperience, 'steps' | 'taskType' | 'conditions' | 'procedureId'> & { procedureId: string }, context: ScopeContext): ProcedureLearningResult {
    this.authorize(input.scopeId, context)
    const existing = this.records.get(keyOf(input.scopeId, input.procedureId))
    if (!existing) return this.reject({ ...input, steps: [], taskType: 'unknown' }, input.procedureId, 'PROCEDURE_NOT_FOUND')
    const result = this.learn({
      ...input, taskType: existing.taskType,
      steps: existing.steps.map(step => ({ text: step.text, evidenceIds: [] })),
      conditions: existing.applicability.conditions,
    }, context)
    if (result.status === 'learned') {
      this.audit({ type: 'reused', scopeId: input.scopeId, procedureId: input.procedureId, taskId: input.taskId, sourceId: input.source.id, reason: 'REUSE_OUTCOME_RECORDED', version: result.procedure?.version ?? null })
    }
    return result
  }

  /** Only active, sufficiently corroborated and applicable procedures are reusable. */
  findReusable(query: ProcedureQuery): ReusableProcedure[] {
    this.authorize(query.scopeId, query)
    const taskType = normalized(clean(query.taskType))
    const conditions = new Set((query.conditions ?? []).map(normalized))
    const grants = query.grantedPermissions ?? []
    const result: ReusableProcedure[] = []
    for (const record of this.records.values()) {
      if (record.scopeId !== query.scopeId || record.status !== 'active' || record.confidence < this.promotionThreshold) continue
      if (record.outcomes.successes < this.minimumSuccesses || normalized(record.taskType) !== taskType) continue
      if (!record.applicability.conditions.every(condition => conditions.has(condition))) continue
      if (!subset(record.requiredPermissions, grants)) continue
      result.push({ procedure: clone(record), execution: 'not_executed', reuseReason: 'ACTIVE_ACCEPTED_PROCEDURE' })
    }
    return result.sort((left, right) => right.procedure.confidence - left.procedure.confidence || left.procedure.id.localeCompare(right.procedure.id))
  }

  getProcedure(scopeId: string, procedureIdValue: string, context: ScopeContext): ProcedureRecord | null {
    this.authorize(scopeId, context)
    return clone(this.records.get(keyOf(scopeId, procedureIdValue)) ?? null)
  }

  getVersions(scopeId: string, procedureIdValue: string, context: ScopeContext): ProcedureRecord[] {
    this.authorize(scopeId, context)
    return clone(this.versionHistory.get(keyOf(scopeId, procedureIdValue)) ?? [])
  }

  getAudit(scopeId: string, context: ScopeContext & { procedureId?: string }): ProcedureAudit[] {
    this.authorize(scopeId, context)
    return clone(this.audits.filter(item => item.scopeId === scopeId && (!context.procedureId || item.procedureId === context.procedureId)))
  }
}

export { ProceduralMemoryStore as ProceduralMemory }
export function createProceduralMemory(options: ProceduralMemoryOptions = {}): ProceduralMemoryStore {
  return new ProceduralMemoryStore(options)
}
