/** Evidence-only delivery tuning for non-production environments. */
export type Disclosure = 'minimal' | 'summary' | 'expanded'
export type ReminderLevel = 'off' | 'reduced' | 'standard'
export type TuningEnvironment = 'preview' | 'staging'

export interface DeliveryConfig {
  /** Lower ranks are surfaced first. */
  rank: number
  disclosure: Disclosure
  reminders: ReminderLevel
}

export interface DeliveryObservation {
  /** Unique evidence event id supplied by the trusted usage/result recorder. */
  id: string
  scopeId: string
  strategyId: string
  observedAt: number
  usage: 'used' | 'ignored' | 'not_observed'
  outcome: 'success' | 'failure' | 'corrected' | 'unverified'
  evidence: {
    usageEvidence?: string
    taskResultId?: string
    acceptedTaskResult?: boolean
  }
}

export interface DeliveryVersion {
  version: number
  config: DeliveryConfig
  environment: TuningEnvironment
  createdAt: number
  evidenceIds: string[]
  rolledBackFrom: number | null
  rollbackReason: string | null
}

export interface DeliveryMetrics {
  samples: number
  usageSamples: number
  used: number
  ignored: number
  outcomeSamples: number
  successes: number
  failures: number
  corrections: number
  useRate: number
  errorRate: number
}

export interface ErrorBudget {
  maximumErrorRate: number
  errorRate: number
  remaining: number
  exhausted: boolean
  minimumOutcomeSamples: number
}

export interface DeliveryProposal {
  id: string
  scopeId: string
  strategyId: string
  baseVersion: number
  config: DeliveryConfig
  evidenceIds: string[]
  metrics: DeliveryMetrics
  createdAt: number
  status: 'proposed' | 'applied' | 'stale'
}

export interface DeliveryAudit {
  id: string
  type: 'registered' | 'observation_accepted' | 'observation_rejected' | 'proposed' | 'applied' | 'rolled_back'
  scopeId: string
  strategyId: string
  at: number
  reason: string
  evidenceIds: string[]
  version: number | null
  details: JsonRecord
  silent: true
}

export type JsonRecord = { [key: string]: null | boolean | number | string | string[] }

export interface TuningEvaluation {
  status: 'insufficient_evidence' | 'no_change' | 'proposed' | 'rolled_back'
  scopeId: string
  strategyId: string
  metrics: DeliveryMetrics
  errorBudget: ErrorBudget
  proposal?: DeliveryProposal
  version?: DeliveryVersion
}

export interface DeliveryTuningOptions {
  now?: () => number
  minimumSamples?: number
  maximumErrorRate?: number
}

interface VersionedObservation extends DeliveryObservation {
  configVersion: number
}

interface StrategyState {
  scopeId: string
  strategyId: string
  environment: TuningEnvironment
  config: DeliveryConfig
  version: number
  createdAt: number
  observations: VersionedObservation[]
  seenEvidence: Set<string>
  snapshots: DeliveryVersion[]
  versions: DeliveryVersion[]
}

interface ScopeContext { authorizedScopes: readonly string[] }

const defaultConfig: DeliveryConfig = { rank: 100, disclosure: 'summary', reminders: 'standard' }

function failure(code: string): Error {
  return Object.assign(new Error(code), { code })
}
function clone<T>(value: T): T { return structuredClone(value) }
function idText(value: unknown, code = 'INVALID_INPUT'): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 1000) throw failure(code)
  return value.trim()
}
function keyOf(scopeId: string, strategyId: string): string { return scopeId + '\0' + strategyId }
function ratio(numerator: number, denominator: number): number { return denominator ? numerator / denominator : 0 }

/** No exposure counts, similarity scores, synthetic clicks or randomized A/B variants are accepted. */
export class DeliveryTuning {
  private readonly now: () => number
  private readonly minimumSamples: number
  private readonly maximumErrorRate: number
  private readonly strategies = new Map<string, StrategyState>()
  private readonly proposals = new Map<string, DeliveryProposal>()
  private readonly audits: DeliveryAudit[] = []
  private sequence = 0

  constructor(options: DeliveryTuningOptions = {}) {
    this.now = options.now ?? Date.now
    this.minimumSamples = options.minimumSamples ?? 20
    this.maximumErrorRate = options.maximumErrorRate ?? 0.2
    if (!Number.isSafeInteger(this.minimumSamples) || this.minimumSamples < 1) throw failure('INVALID_MINIMUM_SAMPLES')
    if (!Number.isFinite(this.maximumErrorRate) || this.maximumErrorRate <= 0 || this.maximumErrorRate >= 1) throw failure('INVALID_ERROR_BUDGET')
  }

  private authorize(scopeId: string, context: ScopeContext): void {
    if (!context.authorizedScopes.includes(scopeId)) throw failure('SCOPE_NOT_AUTHORIZED')
  }

  private audit(input: Omit<DeliveryAudit, 'id' | 'at' | 'silent'>): void {
    this.audits.push({ ...clone(input), id: 'delivery-audit:' + ++this.sequence, at: this.now(), silent: true })
  }

  private state(scopeId: string, strategyId: string, context: ScopeContext): StrategyState {
    this.authorize(scopeId, context)
    const state = this.strategies.get(keyOf(scopeId, strategyId))
    if (!state) throw failure('STRATEGY_NOT_FOUND')
    return state
  }

  register(input: { scopeId: string; strategyId: string; config?: DeliveryConfig; environment?: TuningEnvironment }, context: ScopeContext): DeliveryVersion {
    this.authorize(input.scopeId, context)
    idText(input.strategyId)
    const id = keyOf(input.scopeId, input.strategyId)
    if (this.strategies.has(id)) throw failure('STRATEGY_EXISTS')
    const environment = input.environment ?? 'staging'
    if (!['preview', 'staging'].includes(environment)) throw failure('PRODUCTION_WRITE_DISABLED')
    const config = { ...defaultConfig, ...(input.config ?? {}) }
    if (!Number.isFinite(config.rank) || config.rank < 0 || !['minimal', 'summary', 'expanded'].includes(config.disclosure)
      || !['off', 'reduced', 'standard'].includes(config.reminders)) throw failure('INVALID_DELIVERY_CONFIG')
    const version: DeliveryVersion = {
      version: 0, config: clone(config), environment, createdAt: this.now(), evidenceIds: [],
      rolledBackFrom: null, rollbackReason: null,
    }
    this.strategies.set(id, {
      scopeId: input.scopeId, strategyId: input.strategyId, environment, config: clone(config), version: 0,
      createdAt: this.now(), observations: [], seenEvidence: new Set(), snapshots: [], versions: [version],
    })
    this.audit({ type: 'registered', scopeId: input.scopeId, strategyId: input.strategyId, reason: 'BASELINE_REGISTERED', evidenceIds: [], version: 0, details: { environment } })
    return clone(version)
  }

  recordObservation(input: DeliveryObservation, context: ScopeContext): { accepted: boolean; reason: string } {
    const state = this.state(input.scopeId, input.strategyId, context)
    idText(input.id)
    if (!Number.isFinite(input.observedAt)) throw failure('INVALID_OBSERVATION_TIME')
    const raw = input as DeliveryObservation & { experimentId?: string; variant?: string; randomized?: boolean }
    let reason = ''
    if (raw.experimentId || raw.variant || raw.randomized !== undefined) reason = 'UNEVIDENCED_EXPERIMENT_NOT_ALLOWED'
    if (!['used', 'ignored', 'not_observed'].includes(input.usage) || !['success', 'failure', 'corrected', 'unverified'].includes(input.outcome)) reason = 'INVALID_OBSERVATION'
    const usageEvidence = input.evidence?.usageEvidence
    const resultEvidence = input.evidence?.taskResultId
    if (['used', 'ignored'].includes(input.usage) && !usageEvidence) reason = 'USAGE_TRACE_REQUIRED'
    if (['success', 'failure', 'corrected'].includes(input.outcome) && (!resultEvidence || input.evidence?.acceptedTaskResult !== true)) reason = 'ACCEPTED_TASK_RESULT_REQUIRED'
    if (input.usage === 'not_observed' && input.outcome === 'unverified') reason = 'REAL_USAGE_OR_TASK_RESULT_REQUIRED'
    if (state.seenEvidence.has(input.id) || (usageEvidence && state.seenEvidence.has(usageEvidence)) || (resultEvidence && state.seenEvidence.has(resultEvidence))) reason = 'DUPLICATE_EVIDENCE'
    if (reason) {
      this.audit({ type: 'observation_rejected', scopeId: input.scopeId, strategyId: input.strategyId, reason, evidenceIds: [input.id], version: state.version, details: {} })
      return { accepted: false, reason }
    }
    const observation: VersionedObservation = { ...clone(input), configVersion: state.version }
    state.observations.push(observation)
    state.seenEvidence.add(input.id)
    if (usageEvidence) state.seenEvidence.add(usageEvidence)
    if (resultEvidence) state.seenEvidence.add(resultEvidence)
    this.audit({ type: 'observation_accepted', scopeId: input.scopeId, strategyId: input.strategyId, reason: 'VERIFIED_OBSERVATION', evidenceIds: [input.id], version: state.version, details: {} })
    return { accepted: true, reason: 'VERIFIED_OBSERVATION' }
  }

  private metrics(state: StrategyState, version: number): DeliveryMetrics {
    const rows = state.observations.filter(item => item.configVersion === version)
    const used = rows.filter(item => item.usage === 'used').length
    const ignored = rows.filter(item => item.usage === 'ignored').length
    const successes = rows.filter(item => item.outcome === 'success').length
    const failures = rows.filter(item => item.outcome === 'failure').length
    const corrections = rows.filter(item => item.outcome === 'corrected').length
    const usageSamples = used + ignored
    const outcomeSamples = successes + failures + corrections
    return {
      samples: rows.length, usageSamples, used, ignored, outcomeSamples, successes, failures, corrections,
      useRate: ratio(used, usageSamples), errorRate: ratio(failures + corrections, outcomeSamples),
    }
  }


  private budget(state: StrategyState, metrics: DeliveryMetrics): ErrorBudget {
    const exhausted = metrics.outcomeSamples >= this.minimumSamples && metrics.errorRate > this.maximumErrorRate
    return {
      maximumErrorRate: this.maximumErrorRate, errorRate: metrics.errorRate,
      remaining: Math.max(0, 1 - metrics.errorRate / this.maximumErrorRate), exhausted,
      minimumOutcomeSamples: this.minimumSamples,
    }
  }

  evaluate(scopeId: string, strategyId: string, context: ScopeContext): TuningEvaluation {
    const state = this.state(scopeId, strategyId, context)
    const metrics = this.metrics(state, state.version)
    const errorBudget = this.budget(state, metrics)
    if (errorBudget.exhausted && state.version > 0 && state.snapshots.length) {
      const version = this.rollbackState(state, 'ERROR_BUDGET_EXHAUSTED')
      return { status: 'rolled_back', scopeId, strategyId, metrics, errorBudget, version }
    }
    if (metrics.samples < this.minimumSamples) return { status: 'insufficient_evidence', scopeId, strategyId, metrics, errorBudget }
    const config = clone(state.config)
    if (metrics.outcomeSamples >= this.minimumSamples) {
      if (metrics.errorRate > this.maximumErrorRate) {
        config.rank += 1
        config.disclosure = 'minimal'
      } else if (metrics.errorRate <= this.maximumErrorRate / 2 && metrics.useRate >= 0.6) {
        config.rank = Math.max(0, config.rank - 1)
        config.disclosure = 'expanded'
      }
    }
    if (metrics.usageSamples >= this.minimumSamples) {
      if (metrics.useRate <= 0.25) config.reminders = 'off'
      else if (metrics.outcomeSamples >= this.minimumSamples && metrics.useRate >= 0.75 && metrics.errorRate <= this.maximumErrorRate / 2) config.reminders = 'reduced'
    }
    if (JSON.stringify(config) === JSON.stringify(state.config)) return { status: 'no_change', scopeId, strategyId, metrics, errorBudget }
    const evidenceIds = state.observations.filter(item => item.configVersion === state.version).map(item => item.id)
    const proposal: DeliveryProposal = {
      id: 'delivery-proposal:' + ++this.sequence, scopeId, strategyId, baseVersion: state.version,
      config, evidenceIds, metrics: clone(metrics), createdAt: this.now(), status: 'proposed',
    }
    this.proposals.set(proposal.id, proposal)
    this.audit({ type: 'proposed', scopeId, strategyId, reason: 'MINIMUM_SAMPLE_REACHED', evidenceIds, version: state.version, details: { rank: config.rank, disclosure: config.disclosure, reminders: config.reminders } })
    return { status: 'proposed', scopeId, strategyId, metrics, errorBudget, proposal: clone(proposal) }
  }

  /** Applying a proposal is explicit and limited to preview/staging. */
  apply(proposalId: string, input: { authorizedScopes: readonly string[]; environment: TuningEnvironment; approvedBy: string }): DeliveryVersion {
    const proposal = this.proposals.get(proposalId)
    if (!proposal || proposal.status !== 'proposed') throw failure('PROPOSAL_NOT_APPLICABLE')
    const state = this.state(proposal.scopeId, proposal.strategyId, input)
    idText(input.approvedBy)
    if (!['preview', 'staging'].includes(input.environment)) throw failure('PRODUCTION_WRITE_DISABLED')
    if (proposal.baseVersion !== state.version || proposal.metrics.samples < this.minimumSamples) {
      proposal.status = 'stale'
      throw failure('STALE_OR_UNEVIDENCED_PROPOSAL')
    }
    state.snapshots.push(this.currentVersion(state))
    state.config = clone(proposal.config)
    state.environment = input.environment
    state.version += 1
    proposal.status = 'applied'
    const version = this.currentVersion(state, proposal.evidenceIds)
    state.versions.push(version)
    this.audit({ type: 'applied', scopeId: state.scopeId, strategyId: state.strategyId, reason: 'HUMAN_APPROVED_NON_PRODUCTION', evidenceIds: proposal.evidenceIds, version: state.version, details: { environment: input.environment, approvedBy: input.approvedBy } })
    return clone(version)
  }

  private currentVersion(state: StrategyState, evidenceIds: readonly string[] = [], rolledBackFrom: number | null = null, rollbackReason: string | null = null): DeliveryVersion {
    return {
      version: state.version, config: clone(state.config), environment: state.environment,
      createdAt: this.now(), evidenceIds: [...evidenceIds], rolledBackFrom, rollbackReason,
    }
  }

  private rollbackState(state: StrategyState, reason: string): DeliveryVersion {
    if (state.environment !== 'preview' && state.environment !== 'staging') throw failure('PRODUCTION_WRITE_DISABLED')
    const previous = state.snapshots.pop()
    if (!previous) throw failure('ROLLBACK_NOT_AVAILABLE')
    const from = state.version
    state.config = clone(previous.config)
    state.environment = previous.environment
    state.version += 1
    const version = this.currentVersion(state, previous.evidenceIds, from, reason)
    state.versions.push(version)
    this.audit({ type: 'rolled_back', scopeId: state.scopeId, strategyId: state.strategyId, reason, evidenceIds: previous.evidenceIds, version: state.version, details: { rolledBackFrom: from } })
    return version
  }

  rollback(input: { scopeId: string; strategyId: string; reason: string; approvedBy: string }, context: ScopeContext): DeliveryVersion {
    const state = this.state(input.scopeId, input.strategyId, context)
    idText(input.reason)
    idText(input.approvedBy)
    return clone(this.rollbackState(state, 'MANUAL:' + input.reason))
  }

  getStrategy(query: { scopeId: string; strategyId: string }, context: ScopeContext): DeliveryVersion {
    return clone(this.currentVersion(this.state(query.scopeId, query.strategyId, context)))
  }

  getVersions(query: { scopeId: string; strategyId: string }, context: ScopeContext): DeliveryVersion[] {
    return clone(this.state(query.scopeId, query.strategyId, context).versions)
  }

  getRanking(scopeId: string, context: ScopeContext): Array<{ strategyId: string; version: number; config: DeliveryConfig }> {
    this.authorize(scopeId, context)
    return [...this.strategies.values()].filter(item => item.scopeId === scopeId)
      .sort((left, right) => left.config.rank - right.config.rank || left.strategyId.localeCompare(right.strategyId))
      .map(item => ({ strategyId: item.strategyId, version: item.version, config: clone(item.config) }))
  }

  getAudit(scopeId: string, context: ScopeContext & { strategyId?: string }): DeliveryAudit[] {
    this.authorize(scopeId, context)
    return clone(this.audits.filter(item => item.scopeId === scopeId && (!context.strategyId || item.strategyId === context.strategyId)))
  }
}


export { DeliveryTuning as DeliveryTuner }
export function createDeliveryTuning(options: DeliveryTuningOptions = {}): DeliveryTuning {
  return new DeliveryTuning(options)
}
