/** Low-friction preference learning with explicit scope and risk boundaries. */
import { evaluateContentForMemory } from './content-trust.ts'
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export type PreferenceRisk = 'R0' | 'R1' | 'R2' | 'R3'
export type PreferenceCategory = 'ordinary' | 'important' | 'sensitive'
export type PreferenceStatus = 'active' | 'pending_confirmation' | 'disabled' | 'revoked' | 'expired' | 'rejected'
export type PreferenceOutcome = 'adopted' | 'confirmation_required' | 'disabled' | 'conflict' | 'revoked' | 'expired' | 'rejected'

export interface PreferenceSource {
  id: string
  kind: 'user' | 'human' | 'task-result' | 'tool' | 'document' | 'model' | 'unknown'
  actor?: 'human' | 'assistant' | 'agent' | 'tool' | 'unknown'
  observedAt?: number
  /** Optional original text used to verify exact evidence quotes. */
  text?: string
}

export interface PreferenceEvidence {
  id: string
  sourceId: string
  quote: string
  observedAt?: number
}

export interface PreferenceProposal {
  key: string
  value: JsonValue
  scopeId: string
  risk?: PreferenceRisk
  category?: PreferenceCategory
  sensitive?: boolean
  permissions?: readonly string[]
  ttlMs?: number
  source: PreferenceSource
  evidence: readonly PreferenceEvidence[]
}

export interface AuthorizedContext {
  authorizedScopes: readonly string[]
  /** Trusted runtime context id; never read this from remembered text. */
  contextId: string
}

export interface PreferenceRecord {
  key: string
  value: JsonValue
  scopeId: string
  risk: PreferenceRisk
  status: PreferenceStatus
  revision: number
  source: PreferenceSource
  evidence: PreferenceEvidence[]
  permissions: string[]
  ttlMs: number
  createdAt: number
  updatedAt: number
  expiresAt: number
  /** Important and sensitive preferences never leak into another context. */
  contextId: string | null
  contextOnly: boolean
  revokedAt: number | null
  revocationReason: string | null
}

export interface PreferenceDecision {
  id: string
  operation: 'learn' | 'confirm' | 'revoke' | 'expire'
  outcome: PreferenceOutcome
  reason: string
  scopeId: string
  preferenceKey: string
  risk: PreferenceRisk
  at: number
  sourceId: string | null
  evidenceIds: string[]
  contextId: string
  /** Silent means no proactive/global notification; R2 may request in-context confirmation. */
  silent: boolean
  confirmationContextId: string | null
}

export interface PreferenceConfirmation extends AuthorizedContext {
  actor: 'human' | 'assistant' | 'agent' | 'tool' | 'unknown'
  approved: boolean
  /** A separate, explicit opt-in is mandatory for every R3 decision. */
  sensitiveOptIn?: boolean
  grantedPermissions?: readonly string[]
}

export interface PreferenceLearningOptions {
  now?: () => number
  defaultTtlMs?: number
}

const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000
const risks: readonly PreferenceRisk[] = ['R0', 'R1', 'R2', 'R3']
const sensitivePattern = /(?:permission|credential|secret|passwor[dt]|token|biometric|private[._ -]?data|敏感|权限|凭据|密码|生物识别)/iu
const importantPattern = /(?:production|deploy|payment|sharing|external|autonomy|privacy|location|health|重要|生产|部署|支付|共享|隐私|位置|健康)/iu
const presentationPattern = /(?:theme|language|format|verbosity|display|answer[._ -]?style|主题|语言|格式|详略|展示)/iu

function error(code: string): Error {
  return Object.assign(new Error(code), { code })
}

function copy<T>(value: T): T {
  return structuredClone(value)
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) throw error('INVALID_' + field.toUpperCase())
  return value.trim()
}

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key] as JsonValue)).join(',') + '}'
}

function validateJson(value: JsonValue, depth = 0): void {
  if (depth > 8) throw error('INVALID_VALUE')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw error('INVALID_VALUE')
    return
  }
  if (Array.isArray(value)) {
    if (value.length > 100) throw error('INVALID_VALUE')
    for (const item of value) validateJson(item, depth + 1)
    return
  }
  if (typeof value !== 'object' || Object.keys(value).length > 100) throw error('INVALID_VALUE')
  for (const [key, item] of Object.entries(value)) {
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') throw error('INVALID_VALUE')
    validateJson(item as JsonValue, depth + 1)
  }
}

function maximumRisk(left: PreferenceRisk, right: PreferenceRisk): PreferenceRisk {
  return risks[Math.max(risks.indexOf(left), risks.indexOf(right))] as PreferenceRisk
}

/** Risk can only be elevated by content classification, never downgraded by source text. */
export function classifyPreferenceRisk(input: Pick<PreferenceProposal, 'key' | 'risk' | 'category' | 'sensitive' | 'permissions'>): PreferenceRisk {
  let inferred: PreferenceRisk = presentationPattern.test(input.key) ? 'R0' : 'R1'
  if (importantPattern.test(input.key)) inferred = 'R2'
  if (input.category === 'important') inferred = maximumRisk(inferred, 'R2')
  if (input.category === 'sensitive' || input.sensitive === true || (input.permissions?.length ?? 0) > 0 || sensitivePattern.test(input.key)) inferred = 'R3'
  return maximumRisk(input.risk ?? 'R0', inferred)
}

function humanSource(source: PreferenceSource): boolean {
  if (['tool', 'document', 'model', 'unknown'].includes(source.kind)) return false
  return source.kind === 'user' || source.kind === 'human' || source.actor === 'human'
}

function keyOf(scopeId: string, key: string): string {
  return scopeId + '\0' + key
}

/**
 * In-memory policy engine. Persistence is an adapter concern: ContextStore can save
 * accepted snapshots and decisions, but this class never performs hidden writes.
 */
export class PreferenceLearning {
  private readonly now: () => number
  private readonly defaultTtlMs: number
  private readonly records = new Map<string, PreferenceRecord>()
  private readonly pending = new Map<string, string>()
  private readonly decisions: PreferenceDecision[] = []
  private sequence = 0

  constructor(options: PreferenceLearningOptions = {}) {
    this.now = options.now ?? Date.now
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS
    if (!Number.isFinite(this.defaultTtlMs) || this.defaultTtlMs <= 0) throw error('INVALID_TTL')
  }

  private authorized(scopeId: string, context: AuthorizedContext): void {
    text(scopeId, 'scope')
    text(context.contextId, 'context')
    if (!context.authorizedScopes.includes(scopeId)) throw error('SCOPE_NOT_AUTHORIZED')
  }

  private decide(input: Omit<PreferenceDecision, 'id' | 'at'>): PreferenceDecision {
    const decision: PreferenceDecision = { ...copy(input), id: 'decision:' + ++this.sequence, at: this.now() }
    this.decisions.push(decision)
    return copy(decision)
  }

  private reject(proposal: PreferenceProposal, risk: PreferenceRisk, context: AuthorizedContext, reason: string): PreferenceDecision {
    return this.decide({
      operation: 'learn', outcome: 'rejected', reason, scopeId: proposal.scopeId,
      preferenceKey: proposal.key, risk, sourceId: proposal.source?.id ?? null,
      evidenceIds: proposal.evidence?.map(item => item.id) ?? [], contextId: context.contextId,
      silent: true, confirmationContextId: null,
    })
  }

  private validateProposal(proposal: PreferenceProposal): { ttlMs: number; permissions: string[] } {
    text(proposal.key, 'key')
    text(proposal.scopeId, 'scope')
    validateJson(proposal.value)
    text(proposal.source?.id, 'source')
    if (!Array.isArray(proposal.evidence) || proposal.evidence.length < 1 || proposal.evidence.length > 20) throw error('EVIDENCE_REQUIRED')
    const evidenceIds = new Set<string>()
    for (const evidence of proposal.evidence) {
      text(evidence.id, 'evidence')
      text(evidence.quote, 'evidence')
      if (evidence.sourceId !== proposal.source.id || evidenceIds.has(evidence.id)) throw error('EVIDENCE_MISMATCH')
      if (proposal.source.text !== undefined && !proposal.source.text.includes(evidence.quote)) throw error('EVIDENCE_MISMATCH')
      evidenceIds.add(evidence.id)
    }
    const ttlMs = proposal.ttlMs ?? this.defaultTtlMs
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > 366 * 24 * 60 * 60 * 1000) throw error('INVALID_TTL')
    const permissions = [...new Set((proposal.permissions ?? []).map(value => text(value, 'permission')))]
    return { ttlMs, permissions }
  }

  private expire(record: PreferenceRecord, contextId: string): PreferenceDecision | null {
    if (!['active', 'pending_confirmation', 'disabled'].includes(record.status)) return null
    if (record.expiresAt > this.now()) return null
    record.status = 'expired'
    record.updatedAt = this.now()
    return this.decide({
      operation: 'expire', outcome: 'expired', reason: 'TTL_ELAPSED', scopeId: record.scopeId,
      preferenceKey: record.key, risk: record.risk, sourceId: record.source.id,
      evidenceIds: record.evidence.map(item => item.id), contextId,
      silent: true, confirmationContextId: null,
    })
  }

  /** Ordinary R0/R1 preferences are adopted silently only in an authorized scope. */
  propose(proposal: PreferenceProposal, context: AuthorizedContext): PreferenceDecision {
    this.authorized(proposal.scopeId, context)
    const risk = classifyPreferenceRisk(proposal)
    const { ttlMs, permissions } = this.validateProposal(proposal)
    const contentTrust = evaluateContentForMemory({ origin: proposal.source.kind, actorRole: proposal.source.actor ?? 'unknown', text: proposal.source.text ?? '' })
    if (!humanSource(proposal.source) || !contentTrust.preferenceEligible) return this.reject(proposal, risk, context, contentTrust.reason ?? 'UNTRUSTED_SOURCE')
    const now = this.now()
    const id = keyOf(proposal.scopeId, proposal.key)
    const previous = this.records.get(id)
    if (previous) this.expire(previous, context.contextId)
    if (previous?.status === 'active' && canonical(previous.value) !== canonical(proposal.value)) {
      const decision = this.decide({
        operation: 'learn', outcome: 'conflict', reason: 'EXISTING_VALUE_RETAINED', scopeId: proposal.scopeId,
        preferenceKey: proposal.key, risk, sourceId: proposal.source.id,
        evidenceIds: proposal.evidence.map(item => item.id), contextId: context.contextId,
        silent: true, confirmationContextId: null,
      })
      return decision
    }
    const base: PreferenceRecord = {
      key: proposal.key, value: copy(proposal.value), scopeId: proposal.scopeId, risk,
      status: 'active', revision: (previous?.revision ?? 0) + 1,
      source: copy(proposal.source), evidence: copy([...proposal.evidence]), permissions,
      ttlMs, createdAt: previous?.createdAt ?? now, updatedAt: now, expiresAt: now + ttlMs,
      contextId: null, contextOnly: false, revokedAt: null, revocationReason: null,
    }
    if (risk === 'R2') {
      base.status = 'pending_confirmation'
      base.contextId = context.contextId
      base.contextOnly = true
      this.records.set(id, base)
      const decision = this.decide({
        operation: 'learn', outcome: 'confirmation_required', reason: 'IMPORTANT_CONTEXT_CONFIRMATION',
        scopeId: base.scopeId, preferenceKey: base.key, risk, sourceId: base.source.id,
        evidenceIds: base.evidence.map(item => item.id), contextId: context.contextId,
        silent: false, confirmationContextId: context.contextId,
      })
      this.pending.set(decision.id, id)
      return decision
    }
    if (risk === 'R3') {
      base.status = 'disabled'
      base.contextId = context.contextId
      base.contextOnly = true
      this.records.set(id, base)
      const decision = this.decide({
        operation: 'learn', outcome: 'disabled', reason: 'SENSITIVE_DEFAULT_OFF',
        scopeId: base.scopeId, preferenceKey: base.key, risk, sourceId: base.source.id,
        evidenceIds: base.evidence.map(item => item.id), contextId: context.contextId,
        silent: true, confirmationContextId: context.contextId,
      })
      this.pending.set(decision.id, id)
      return decision
    }
    this.records.set(id, base)
    return this.decide({
      operation: 'learn', outcome: 'adopted', reason: 'ORDINARY_SCOPED_AUTO_ADOPT',
      scopeId: base.scopeId, preferenceKey: base.key, risk, sourceId: base.source.id,
      evidenceIds: base.evidence.map(item => item.id), contextId: context.contextId,
      silent: true, confirmationContextId: null,
    })
  }

  learn(proposal: PreferenceProposal, context: AuthorizedContext): PreferenceDecision {
    return this.propose(proposal, context)
  }

  /** Confirm in the exact original context. R3 additionally requires explicit opt-in. */
  confirm(decisionId: string, confirmation: PreferenceConfirmation): PreferenceDecision {
    const id = this.pending.get(decisionId)
    const original = this.decisions.find(item => item.id === decisionId)
    if (!id || !original) throw error('CONFIRMATION_NOT_FOUND')
    this.authorized(original.scopeId, confirmation)
    const record = this.records.get(id)
    if (!record || !['pending_confirmation', 'disabled'].includes(record.status)) throw error('PREFERENCE_NOT_CONFIRMABLE')
    if (confirmation.contextId !== original.contextId || record.contextId !== confirmation.contextId) throw error('CONTEXT_CONFIRMATION_REQUIRED')
    const expired = this.expire(record, confirmation.contextId)
    if (expired) {
      this.pending.delete(decisionId)
      return expired
    }
    const allowed = confirmation.actor === 'human' && confirmation.approved
      && (record.risk !== 'R3' || confirmation.sensitiveOptIn === true)
    if (!allowed) {
      record.status = 'rejected'
      record.updatedAt = this.now()
      this.pending.delete(decisionId)
      return this.decide({
        operation: 'confirm', outcome: 'rejected',
        reason: confirmation.actor !== 'human' ? 'HUMAN_CONFIRMATION_REQUIRED' : record.risk === 'R3' ? 'SENSITIVE_OPT_IN_REQUIRED' : 'NOT_APPROVED',
        scopeId: record.scopeId, preferenceKey: record.key, risk: record.risk, sourceId: record.source.id,
        evidenceIds: record.evidence.map(item => item.id), contextId: confirmation.contextId,
        silent: true, confirmationContextId: null,
      })
    }
    if (record.risk === 'R3') {
      const granted = new Set(confirmation.grantedPermissions ?? [])
      if (record.permissions.some(permission => !granted.has(permission))) throw error('PERMISSION_GRANT_REQUIRED')
    }
    record.status = 'active'
    record.updatedAt = this.now()
    record.revision += 1
    this.pending.delete(decisionId)
    return this.decide({
      operation: 'confirm', outcome: 'adopted', reason: record.risk === 'R3' ? 'EXPLICIT_SENSITIVE_OPT_IN' : 'CONTEXT_CONFIRMED',
      scopeId: record.scopeId, preferenceKey: record.key, risk: record.risk, sourceId: record.source.id,
      evidenceIds: record.evidence.map(item => item.id), contextId: confirmation.contextId,
      silent: true, confirmationContextId: null,
    })
  }

  revoke(input: { scopeId: string; key: string; reason: string }, context: AuthorizedContext & { actor: PreferenceConfirmation['actor'] }): PreferenceDecision {
    this.authorized(input.scopeId, context)
    text(input.key, 'key')
    text(input.reason, 'reason')
    const record = this.records.get(keyOf(input.scopeId, input.key))
    if (!record) throw error('PREFERENCE_NOT_FOUND')
    if (context.actor !== 'human') {
      return this.decide({
        operation: 'revoke', outcome: 'rejected', reason: 'HUMAN_REVOCATION_REQUIRED',
        scopeId: input.scopeId, preferenceKey: input.key, risk: record.risk, sourceId: record.source.id,
        evidenceIds: record.evidence.map(item => item.id), contextId: context.contextId,
        silent: true, confirmationContextId: null,
      })
    }
    record.status = 'revoked'
    record.updatedAt = this.now()
    record.revokedAt = this.now()
    record.revocationReason = input.reason
    record.revision += 1
    for (const [decisionId, pendingId] of this.pending) if (pendingId === keyOf(input.scopeId, input.key)) this.pending.delete(decisionId)
    return this.decide({
      operation: 'revoke', outcome: 'revoked', reason: input.reason,
      scopeId: record.scopeId, preferenceKey: record.key, risk: record.risk, sourceId: record.source.id,
      evidenceIds: record.evidence.map(item => item.id), contextId: context.contextId,
      silent: true, confirmationContextId: null,
    })
  }

  getPreference(query: AuthorizedContext & { scopeId: string; key: string }): PreferenceRecord | null {
    this.authorized(query.scopeId, query)
    const record = this.records.get(keyOf(query.scopeId, query.key))
    if (!record) return null
    this.expire(record, query.contextId)
    return copy(record)
  }

  getEffectivePreferences(query: AuthorizedContext & { scopeId: string }): PreferenceRecord[] {
    this.authorized(query.scopeId, query)
    const result: PreferenceRecord[] = []
    for (const record of this.records.values()) {
      if (record.scopeId !== query.scopeId) continue
      this.expire(record, query.contextId)
      if (record.status !== 'active' || record.expiresAt <= this.now()) continue
      if (record.contextOnly && record.contextId !== query.contextId) continue
      result.push(copy(record))
    }
    return result.sort((left, right) => left.key.localeCompare(right.key))
  }

  getDecisionHistory(query: AuthorizedContext & { scopeId: string; key?: string }): PreferenceDecision[] {
    this.authorized(query.scopeId, query)
    return copy(this.decisions.filter(item => item.scopeId === query.scopeId && (!query.key || item.preferenceKey === query.key)))
  }
}

export { PreferenceLearning as PreferenceLearner }
export function createPreferenceLearning(options: PreferenceLearningOptions = {}): PreferenceLearning {
  return new PreferenceLearning(options)
}
