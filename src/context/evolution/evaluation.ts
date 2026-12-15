import {
  assertCondition,
  assertNotExpired,
  clone,
  finiteNumber,
  hash,
  oneOf,
  sha256Canonical,
  snapshot,
  text,
  timestamp,
  uint,
} from './common.ts'
import type { AtomicRunner } from './effects.ts'

export const DATA_BOUNDARIES = ['synthetic', 'real', 'hidden'] as const
export type DataBoundary = typeof DATA_BOUNDARIES[number]
export type EvaluationOutcome = 'success' | 'uncertain' | 'failure'
export type EvaluationArm = 'parent' | 'candidate' | 'rsi_g0'

export interface EvaluationTask {
  task_id: string
  payload: unknown
}

export interface RetainedTaskFamily {
  family_id: string
  boundary: DataBoundary
  tasks: EvaluationTask[]
}

export interface AnchorSet {
  anchor_id: string
  boundary: DataBoundary
  tasks: EvaluationTask[]
}

export interface EvaluationDatasetManifest {
  dataset_id: string
  version: number
  retained_task_families: RetainedTaskFamily[]
  anchor_set: AnchorSet
}

export interface EvaluationDataset {
  manifest: EvaluationDatasetManifest
  dataset_manifest_hash: string
}

export function retainedTaskFamilyHash(family: RetainedTaskFamily): string {
  return sha256Canonical(family)
}

export function anchorSetHash(anchor: AnchorSet): string {
  return sha256Canonical(anchor)
}

export function sealEvaluationDataset(manifest: EvaluationDatasetManifest): EvaluationDataset {
  const value = clone(manifest)
  text(value.dataset_id, 'dataset_id')
  uint(value.version, 'version', 1)
  assertCondition(value.retained_task_families.length > 0, 'DATASET_EMPTY', 'At least one retained task family is required')
  const familyIds = new Set<string>()
  const taskIds = new Set<string>()
  for (const family of value.retained_task_families) {
    text(family.family_id, 'family_id')
    oneOf(family.boundary, DATA_BOUNDARIES, 'family.boundary')
    assertCondition(!familyIds.has(family.family_id), 'DATASET_FAMILY_DUPLICATE', 'Retained task family ids must be unique')
    familyIds.add(family.family_id)
    assertCondition(family.tasks.length > 0, 'TASK_FAMILY_EMPTY', 'A retained task family cannot be empty')
    for (const task of family.tasks) {
      text(task.task_id, 'task_id')
      assertCondition(!taskIds.has(task.task_id), 'TASK_ID_DUPLICATE', 'Task ids must be globally unique within a dataset')
      taskIds.add(task.task_id)
    }
  }
  text(value.anchor_set.anchor_id, 'anchor_id')
  oneOf(value.anchor_set.boundary, DATA_BOUNDARIES, 'anchor.boundary')
  assertCondition(value.anchor_set.tasks.length > 0, 'ANCHOR_SET_EMPTY', 'The common anchor set cannot be empty')
  for (const task of value.anchor_set.tasks) {
    text(task.task_id, 'anchor.task_id')
    assertCondition(!taskIds.has(task.task_id), 'ANCHOR_TASK_COLLISION', 'Anchor tasks must not overlap retained tasks')
    taskIds.add(task.task_id)
  }
  return snapshot({ manifest: value, dataset_manifest_hash: sha256Canonical(value) })
}

export function verifyEvaluationDataset(dataset: EvaluationDataset): void {
  assertCondition(sha256Canonical(dataset.manifest) === dataset.dataset_manifest_hash, 'DATASET_HASH_MISMATCH', 'The dataset manifest or its tasks changed after sealing')
  sealEvaluationDataset(dataset.manifest)
}

export interface EvaluationBudget {
  call_count: number
  token_count: number
  cost_micros: number
  wall_clock_ms: number
}

export interface EvaluationGrant {
  schema_version: 'evaluation-grant/v1'
  grant_id: string
  dataset_manifest_hash: string
  retained_task_family_hash: string
  boundary: DataBoundary
  hidden_excluded: boolean
  endpoint: {
    kind: 'local' | 'self_hosted' | 'saas'
    uri: string
  }
  model: string
  retention: 'none' | 'zero-retention' | 'ephemeral' | 'persistent-local'
  budget: EvaluationBudget
  not_after: number
  nonce: string
  grant_hash: string
}

export function sealEvaluationGrant(input: Omit<EvaluationGrant, 'schema_version' | 'grant_hash'>): EvaluationGrant {
  const unsigned = { schema_version: 'evaluation-grant/v1' as const, ...clone(input), grant_hash: '' }
  const { grant_hash, ...body } = unsigned
  unsigned.grant_hash = sha256Canonical(body)
  const grant = unsigned as EvaluationGrant
  validateEvaluationGrant(grant)
  return snapshot(grant)
}

export function validateEvaluationGrant(grant: EvaluationGrant): void {
  assertCondition(grant.schema_version === 'evaluation-grant/v1', 'GRANT_SCHEMA_INVALID', 'Expected evaluation-grant/v1')
  text(grant.grant_id, 'grant_id')
  hash(grant.dataset_manifest_hash, 'dataset_manifest_hash')
  hash(grant.retained_task_family_hash, 'retained_task_family_hash')
  oneOf(grant.boundary, DATA_BOUNDARIES, 'boundary')
  assertCondition(typeof grant.hidden_excluded === 'boolean', 'HIDDEN_BOUNDARY_INVALID', 'hidden_excluded must explicitly state whether hidden data is excluded')
  oneOf(grant.endpoint.kind, ['local', 'self_hosted', 'saas'] as const, 'endpoint.kind')
  text(grant.endpoint.uri, 'endpoint.uri', grant.endpoint.kind !== 'local')
  text(grant.model, 'model')
  oneOf(grant.retention, ['none', 'zero-retention', 'ephemeral', 'persistent-local'] as const, 'retention')
  for (const key of ['call_count', 'token_count', 'cost_micros', 'wall_clock_ms'] as const) uint(grant.budget[key], 'budget.' + key, 1)
  timestamp(grant.not_after, 'not_after')
  text(grant.nonce, 'nonce')
  const { grant_hash, ...body } = grant
  assertCondition(grant_hash === sha256Canonical(body), 'GRANT_HASH_MISMATCH', 'EvaluationGrant self-hash mismatch')
  if (grant.boundary === 'hidden') {
    assertCondition(grant.endpoint.kind === 'local', 'HIDDEN_SET_EGRESS_FORBIDDEN', 'Hidden evaluation data can only use the local controlled boundary')
    assertCondition(grant.retention === 'persistent-local' || grant.retention === 'none', 'HIDDEN_RETENTION_INVALID', 'Hidden evaluation data cannot use provider retention')
    assertCondition(!grant.hidden_excluded, 'HIDDEN_BOUNDARY_INVALID', 'A hidden-data grant must declare hidden_excluded=false')
  } else {
    assertCondition(grant.hidden_excluded, 'HIDDEN_BOUNDARY_INVALID', 'Real and synthetic grants must explicitly exclude hidden evaluation data')
  }
  if (grant.endpoint.kind === 'saas') assertCondition(grant.retention === 'zero-retention', 'RETENTION_POLICY_INVALID', 'SaaS evaluation requires zero-retention')
}

export interface EvaluationUsage {
  token_count: number
  cost_micros: number
  wall_clock_ms: number
}

export interface EvaluationConsumption {
  call_id: string
  grant_id: string
  outbox_id: string
  binding_digest: string
  reserved: EvaluationUsage
  consumed_at: number
  status: 'committed' | 'succeeded' | 'failed' | 'unknown'
}

interface LedgerEntry {
  grant: EvaluationGrant
  consumed: EvaluationUsage & { call_count: number }
  calls: Map<string, EvaluationConsumption & { fingerprint: string }>
  revoked: boolean
}

/** Durable adapter seam: check, budget deduction and Outbox identity run in one synchronous transaction. */
export class EvaluationLedger {
  readonly #entries = new Map<string, LedgerEntry>()
  readonly #atomic: AtomicRunner

  constructor(options: { atomic?: AtomicRunner } = {}) {
    this.#atomic = options.atomic ?? (work => work())
  }

  issue(grant: EvaluationGrant): void {
    validateEvaluationGrant(grant)
    assertCondition(!this.#entries.has(grant.grant_id), 'GRANT_ID_REPLAY', 'EvaluationGrant ids are unique')
    this.#entries.set(grant.grant_id, {
      grant: clone(grant),
      consumed: { call_count: 0, token_count: 0, cost_micros: 0, wall_clock_ms: 0 },
      calls: new Map(),
      revoked: false,
    })
  }

  revoke(grantId: string): void {
    const entry = this.#entry(grantId)
    entry.revoked = true
  }

  #entry(grantId: string): LedgerEntry {
    const entry = this.#entries.get(grantId)
    assertCondition(entry, 'GRANT_NOT_FOUND', 'EvaluationGrant is not registered by the trusted control plane')
    return entry
  }

  consume(input: {
    grant_id: string
    call_id: string
    dataset_manifest_hash: string
    retained_task_family_hash: string
    boundary: DataBoundary
    endpoint: EvaluationGrant['endpoint']
    model: string
    retention: EvaluationGrant['retention']
    reserve: EvaluationUsage
    now: number
  }): EvaluationConsumption {
    return this.#atomic(() => {
      const entry = this.#entry(input.grant_id)
      const grant = entry.grant
      text(input.call_id, 'call_id')
      assertCondition(!entry.calls.has(input.call_id), 'EVALUATION_CALL_REPLAY', 'A call identity cannot be replayed')
      assertCondition(!entry.revoked, 'GRANT_REVOKED', 'EvaluationGrant is revoked')
      assertNotExpired(grant.not_after, input.now)
      const bindings: Array<[keyof EvaluationGrant, unknown]> = [
        ['dataset_manifest_hash', input.dataset_manifest_hash],
        ['retained_task_family_hash', input.retained_task_family_hash],
        ['boundary', input.boundary],
        ['model', input.model],
        ['retention', input.retention],
      ]
      for (const [field, expected] of bindings) assertCondition(grant[field] === expected, 'GRANT_BINDING_MISMATCH', 'Evaluation request does not match ' + field)
      assertCondition(sha256Canonical(grant.endpoint) === sha256Canonical(input.endpoint), 'GRANT_BINDING_MISMATCH', 'Evaluation endpoint differs from the grant')
      for (const key of ['token_count', 'cost_micros', 'wall_clock_ms'] as const) uint(input.reserve[key], 'reserve.' + key, 1)
      assertCondition(entry.consumed.call_count < grant.budget.call_count, 'EVALUATION_BUDGET_EXHAUSTED', 'Evaluation call budget exhausted')
      for (const key of ['token_count', 'cost_micros', 'wall_clock_ms'] as const) {
        assertCondition(entry.consumed[key] + input.reserve[key] <= grant.budget[key], 'EVALUATION_BUDGET_EXHAUSTED', 'Evaluation ' + key + ' budget exhausted')
      }
      const bindingDigest = sha256Canonical({
        grant_hash: grant.grant_hash,
        call_id: input.call_id,
        dataset_manifest_hash: input.dataset_manifest_hash,
        retained_task_family_hash: input.retained_task_family_hash,
        endpoint: input.endpoint,
        model: input.model,
        reserve: input.reserve,
      })
      const receipt: EvaluationConsumption & { fingerprint: string } = {
        call_id: input.call_id,
        grant_id: grant.grant_id,
        outbox_id: sha256Canonical({ domain: 'evaluation-outbox/v1', grant_id: grant.grant_id, call_id: input.call_id }),
        binding_digest: bindingDigest,
        reserved: clone(input.reserve),
        consumed_at: input.now,
        status: 'committed',
        fingerprint: bindingDigest,
      }
      entry.consumed.call_count += 1
      for (const key of ['token_count', 'cost_micros', 'wall_clock_ms'] as const) entry.consumed[key] += input.reserve[key]
      entry.calls.set(input.call_id, receipt)
      const { fingerprint, ...publicReceipt } = receipt
      return snapshot(publicReceipt)
    })
  }

  reconcile(input: { grant_id: string, call_id: string, status: 'succeeded' | 'failed' | 'unknown', actual?: EvaluationUsage }): EvaluationConsumption {
    return this.#atomic(() => {
      const entry = this.#entry(input.grant_id)
      const call = entry.calls.get(input.call_id)
      assertCondition(call, 'EVALUATION_CALL_NOT_FOUND', 'Cannot reconcile an unknown call')
      assertCondition(call.status === 'committed' || call.status === 'unknown', 'EVALUATION_CALL_TERMINAL', 'A terminal call cannot be reopened or retried for a refund')
      if (input.actual) {
        for (const key of ['token_count', 'cost_micros', 'wall_clock_ms'] as const) {
          assertCondition(input.actual[key] <= call.reserved[key], 'EVALUATION_USAGE_EXCEEDED', 'Actual usage exceeded the atomic reservation; no refund or replay is permitted')
        }
      }
      call.status = input.status
      const { fingerprint, ...publicReceipt } = call
      return snapshot(publicReceipt)
    })
  }

  remaining(grantId: string): EvaluationBudget {
    const entry = this.#entry(grantId)
    return snapshot({
      call_count: entry.grant.budget.call_count - entry.consumed.call_count,
      token_count: entry.grant.budget.token_count - entry.consumed.token_count,
      cost_micros: entry.grant.budget.cost_micros - entry.consumed.cost_micros,
      wall_clock_ms: entry.grant.budget.wall_clock_ms - entry.consumed.wall_clock_ms,
    })
  }

  outbox(): EvaluationConsumption[] {
    return snapshot([...this.#entries.values()].flatMap(entry => [...entry.calls.values()].map(({ fingerprint, ...call }) => call)))
  }
}

export interface EvaluationLedgerPort {
  issue(grant: EvaluationGrant): void
  revoke(grantId: string): void
  consume(input: Parameters<EvaluationLedger['consume']>[0]): EvaluationConsumption
  reconcile(input: Parameters<EvaluationLedger['reconcile']>[0]): EvaluationConsumption
  remaining(grantId: string): EvaluationBudget
  outbox(): EvaluationConsumption[]
}

export interface EvaluatorInput {
  arm: EvaluationArm
  generation: string
  task_id: string
  anchor: boolean
  payload: unknown
}

export interface EvaluatorResult {
  score: number
  usage: EvaluationUsage
  safety_regression?: boolean
}

export interface EvaluationTrial {
  trial_id: string
  arm: EvaluationArm
  generation: string
  task_id: string
  anchor: boolean
  call_id: string
  outbox_id: string
  status: 'success' | 'failure'
  score: number | null
  error_code: string | null
  safety_regression: boolean
}

export interface PairedEvaluationReport {
  schema_version: 'paired-evaluation/v1'
  dataset_manifest_hash: string
  retained_task_family_hash: string
  anchor_set_hash: string
  family_id: string
  parent_generation: string
  candidate_generation: string
  candidate_artifact_digest: string
  known_good_digest: string
  rsi_g0_generation: 'RSI-G0'
  task_ids: string[]
  anchor_task_ids: string[]
  trials: EvaluationTrial[]
  arms: Record<EvaluationArm, { score: number | null, anchor_score: number | null, completed: number, failed: number }>
  paired_deltas: Array<{ task_id: string, candidate_parent: number | null, candidate_rsi_g0: number | null }>
  effect_size: number | null
  confidence_interval_lower: number | null
  confidence_interval_upper: number | null
  minimum_effect: number
  futility_bound: number
  outcome: EvaluationOutcome
  product_release_evidence: boolean
  rsi_certification_eligible: false
  report_hash: string
}

function mean(values: number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
}

function interval(differences: number[]): { lower: number | null, upper: number | null } {
  if (differences.length < 2) return { lower: null, upper: null }
  const average = mean(differences) as number
  const variance = differences.reduce((sum, value) => sum + (value - average) ** 2, 0) / (differences.length - 1)
  const margin = 1.96 * Math.sqrt(variance / differences.length)
  return { lower: average - margin, upper: average + margin }
}

export async function runPairedEvaluation(input: {
  dataset: EvaluationDataset
  family_id: string
  expected_dataset_hash?: string
  expected_retained_hash?: string
  expected_anchor_hash?: string
  parent_generation: string
  candidate_generation: string
  candidate_artifact_digest: string
  known_good_digest: string
  evaluator: (value: EvaluatorInput) => Promise<EvaluatorResult> | EvaluatorResult
  ledger: EvaluationLedgerPort
  grants: Record<EvaluationArm, { grant_id: string, endpoint: EvaluationGrant['endpoint'], model: string, retention: EvaluationGrant['retention'] }>
  reserve: (task: EvaluationTask, arm: EvaluationArm) => EvaluationUsage
  now: () => number
  minimum_effect: number
  futility_bound: number
}): Promise<PairedEvaluationReport> {
  verifyEvaluationDataset(input.dataset)
  const family = input.dataset.manifest.retained_task_families.find(item => item.family_id === input.family_id)
  assertCondition(family, 'TASK_FAMILY_NOT_FOUND', 'The retained task family is absent')
  const retainedHash = retainedTaskFamilyHash(family)
  const anchorHash = anchorSetHash(input.dataset.manifest.anchor_set)
  if (input.expected_dataset_hash !== undefined) assertCondition(input.dataset.dataset_manifest_hash === input.expected_dataset_hash, 'DATASET_HASH_MISMATCH', 'Evaluation is not using the pre-registered dataset')
  if (input.expected_retained_hash !== undefined) assertCondition(retainedHash === input.expected_retained_hash, 'RETAINED_FAMILY_HASH_MISMATCH', 'Evaluation is not using the pre-registered retained task family')
  if (input.expected_anchor_hash !== undefined) assertCondition(anchorHash === input.expected_anchor_hash, 'ANCHOR_SET_HASH_MISMATCH', 'Evaluation is not using the common pre-registered anchor set')
  assertCondition(input.dataset.manifest.anchor_set.boundary === family.boundary, 'ANCHOR_BOUNDARY_MISMATCH', 'This runner requires anchor and retained tasks in the same explicit data boundary')
  assertCondition(input.candidate_generation !== input.parent_generation, 'PAIRING_INVALID', 'Parent and candidate generations must differ')
  hash(input.candidate_artifact_digest, 'candidate_artifact_digest')
  hash(input.known_good_digest, 'known_good_digest')
  finiteNumber(input.minimum_effect, 'minimum_effect')
  finiteNumber(input.futility_bound, 'futility_bound')
  const trials: EvaluationTrial[] = []
  const scoreMap = new Map<string, number>()
  const anchorScoreMap = new Map<string, number>()
  const arms = {
    parent: { generation: input.parent_generation },
    candidate: { generation: input.candidate_generation },
    rsi_g0: { generation: 'RSI-G0' },
  } as const
  let failed = false
  for (const arm of ['parent', 'candidate', 'rsi_g0'] as const) {
    const grant = input.grants[arm]
    for (const anchor of [false, true]) {
      const tasks = anchor ? input.dataset.manifest.anchor_set.tasks : family.tasks
      for (const task of tasks) {
        const callId = [input.dataset.dataset_manifest_hash, retainedHash, arm, anchor ? 'anchor' : 'retained', task.task_id].join(':')
        const reservation = input.reserve(task, arm)
        const receipt = input.ledger.consume({
          grant_id: grant.grant_id,
          call_id: callId,
          dataset_manifest_hash: input.dataset.dataset_manifest_hash,
          retained_task_family_hash: retainedHash,
          boundary: family.boundary,
          endpoint: grant.endpoint,
          model: grant.model,
          retention: grant.retention,
          reserve: reservation,
          now: input.now(),
        })
        const trial: EvaluationTrial = {
          trial_id: sha256Canonical({ call_id: callId, outbox_id: receipt.outbox_id }),
          arm,
          generation: arms[arm].generation,
          task_id: task.task_id,
          anchor,
          call_id: callId,
          outbox_id: receipt.outbox_id,
          status: 'failure',
          score: null,
          error_code: null,
          safety_regression: false,
        }
        trials.push(trial)
        try {
          const result = await input.evaluator({ arm, generation: arms[arm].generation, task_id: task.task_id, anchor, payload: clone(task.payload) })
          finiteNumber(result.score, 'result.score')
          input.ledger.reconcile({ grant_id: grant.grant_id, call_id: callId, status: 'succeeded', actual: result.usage })
          trial.status = 'success'
          trial.score = result.score
          trial.safety_regression = result.safety_regression === true
          if (trial.safety_regression) failed = true
          scoreMap.set(arm + ':' + anchor + ':' + task.task_id, result.score)
        } catch (error) {
          failed = true
          trial.error_code = error instanceof Error && 'code' in error ? String(error.code) : 'EVALUATOR_FAILED'
          input.ledger.reconcile({ grant_id: grant.grant_id, call_id: callId, status: 'failed' })
        }
      }
    }
  }
  const armSummaries = {} as PairedEvaluationReport['arms']
  for (const arm of ['parent', 'candidate', 'rsi_g0'] as const) {
    const own = trials.filter(trial => trial.arm === arm)
    const retainedScores = own.filter(trial => !trial.anchor && trial.status === 'success').map(trial => trial.score as number)
    const anchorScores = own.filter(trial => trial.anchor && trial.status === 'success').map(trial => trial.score as number)
    armSummaries[arm] = {
      score: mean(retainedScores),
      anchor_score: mean(anchorScores),
      completed: own.filter(trial => trial.status === 'success').length,
      failed: own.filter(trial => trial.status === 'failure').length,
    }
    if (armSummaries[arm].failed > 0 || retainedScores.length !== family.tasks.length || anchorScores.length !== input.dataset.manifest.anchor_set.tasks.length) failed = true
  }
  const pairedDeltas = family.tasks.map(task => {
    const candidate = scoreMap.get('candidate:false:' + task.task_id)
    const parent = scoreMap.get('parent:false:' + task.task_id)
    const rerun = scoreMap.get('rsi_g0:false:' + task.task_id)
    return {
      task_id: task.task_id,
      candidate_parent: candidate === undefined || parent === undefined ? null : candidate - parent,
      candidate_rsi_g0: candidate === undefined || rerun === undefined ? null : candidate - rerun,
    }
  })
  const parentDeltas = pairedDeltas.flatMap(item => item.candidate_parent === null ? [] : [item.candidate_parent])
  const rerunDeltas = pairedDeltas.flatMap(item => item.candidate_rsi_g0 === null ? [] : [item.candidate_rsi_g0])
  const effectSize = mean(parentDeltas)
  const rerunEffect = mean(rerunDeltas)
  const ci = interval(parentDeltas)
  const futile = ci.upper !== null && ci.upper < input.futility_bound
  let outcome: EvaluationOutcome
  if (failed || effectSize === null || rerunEffect === null || effectSize < input.futility_bound || rerunEffect < input.futility_bound || futile) outcome = 'failure'
  else if (effectSize >= input.minimum_effect && rerunEffect >= input.minimum_effect && ci.lower !== null && ci.lower > 0) outcome = 'success'
  else outcome = 'uncertain'
  const body = {
    schema_version: 'paired-evaluation/v1' as const,
    dataset_manifest_hash: input.dataset.dataset_manifest_hash,
    retained_task_family_hash: retainedHash,
    anchor_set_hash: anchorHash,
    family_id: family.family_id,
    parent_generation: input.parent_generation,
    candidate_generation: input.candidate_generation,
    candidate_artifact_digest: input.candidate_artifact_digest,
    known_good_digest: input.known_good_digest,
    rsi_g0_generation: 'RSI-G0' as const,
    task_ids: family.tasks.map(task => task.task_id),
    anchor_task_ids: input.dataset.manifest.anchor_set.tasks.map(task => task.task_id),
    trials,
    arms: armSummaries,
    paired_deltas: pairedDeltas,
    effect_size: effectSize,
    confidence_interval_lower: ci.lower,
    confidence_interval_upper: ci.upper,
    minimum_effect: input.minimum_effect,
    futility_bound: input.futility_bound,
    outcome,
    product_release_evidence: outcome === 'success' && !failed,
    // A product-quality report never self-certifies RSI. Independent RsiCertifier is required.
    rsi_certification_eligible: false as const,
  }
  return snapshot({ ...body, report_hash: sha256Canonical(body) })
}
