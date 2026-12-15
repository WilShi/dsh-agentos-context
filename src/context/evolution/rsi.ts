import type { PairedEvaluationReport } from './evaluation.ts'
import {
  assertCondition,
  clone,
  hash,
  oneOf,
  sha256Canonical,
  signCanonical,
  snapshot,
  text,
  timestamp,
  uint,
  verifyCanonical,
  type PrivateKeyInput,
  type PublicKeyInput,
} from './common.ts'

export const RSI_PREREGISTRATION_SIGNATURE_DOMAIN = 'agentos-evolution/rsi-preregistration/v1'
export const RSI_CERTIFICATION_SIGNATURE_DOMAIN = 'agentos-evolution/rsi-certification/v1'
export const RSI_GENERATIONS = ['RSI-G0', 'RSI-G1', 'RSI-G2', 'RSI-G3'] as const

export interface RsiBudget {
  token_count: number
  compute_ms: number
  wall_clock_ms: number
  cost_micros: number
  human_review_count: number
}

export interface RsiPairPreRegistration {
  pair_id: string
  parent: 'RSI-G0' | 'RSI-G1' | 'RSI-G2'
  child: 'RSI-G1' | 'RSI-G2' | 'RSI-G3'
  dataset_manifest_hash: string
  retained_task_family_hash: string
  anchor_set_hash: string
  seeds: number[]
  repeats: number
  minimum_effect: number
  confidence_level: number
  multiple_comparison: 'holm' | 'bonferroni'
  futility_bound: number
  max_budget: RsiBudget
}

export interface RsiPreRegistration {
  schema_version: 'rsi-preregistration/v1'
  protocol_id: string
  version: number
  anchor_set_hash: string
  pairs: RsiPairPreRegistration[]
  signed_at: number
  signer_id: string
  registration_hash: string
  signature: string
}

export function signRsiPreRegistration(input: Omit<RsiPreRegistration, 'schema_version' | 'signed_at' | 'registration_hash' | 'signature'>, inputSignedAt: number, privateKey: PrivateKeyInput): RsiPreRegistration {
  const body = { schema_version: 'rsi-preregistration/v1' as const, ...clone(input), signed_at: timestamp(inputSignedAt, 'signed_at') }
  const registrationHash = sha256Canonical(body)
  const signed = { ...body, registration_hash: registrationHash }
  return snapshot({ ...signed, signature: signCanonical(RSI_PREREGISTRATION_SIGNATURE_DOMAIN, signed, privateKey) })
}

export function verifyRsiPreRegistration(registration: RsiPreRegistration, options: { signers: Readonly<Record<string, PublicKeyInput>>, now: number }): void {
  assertCondition(registration.schema_version === 'rsi-preregistration/v1', 'RSI_PREREGISTRATION_INVALID', 'Expected rsi-preregistration/v1')
  text(registration.protocol_id, 'protocol_id')
  uint(registration.version, 'version', 1)
  assertCondition(registration.signed_at <= options.now, 'RSI_TIMESTAMP_INVALID', 'The trusted registration timestamp is in the future')
  hash(registration.anchor_set_hash, 'anchor_set_hash')
  assertCondition(registration.pairs.length >= 3, 'RSI_CHAIN_TOO_SHORT', 'At least three consecutive parent→child pairs are required')
  const retained = new Set<string>()
  for (const [index, pair] of registration.pairs.entries()) {
    assertCondition(pair.parent === RSI_GENERATIONS[index] && pair.child === RSI_GENERATIONS[index + 1], 'RSI_PAIRING_INVALID', 'RSI pairs must be consecutive RSI-G0→G1→G2→G3')
    assertCondition(!/^G[0-6]$/.test(pair.parent) && !/^G[0-6]$/.test(pair.child), 'RSI_NAMESPACE_INVALID', 'Stage gates and RSI generations cannot share namespaces')
    hash(pair.dataset_manifest_hash, 'dataset_manifest_hash')
    hash(pair.retained_task_family_hash, 'retained_task_family_hash')
    hash(pair.anchor_set_hash, 'anchor_set_hash')
    assertCondition(pair.anchor_set_hash === registration.anchor_set_hash, 'ANCHOR_SET_HASH_MISMATCH', 'The public anchor set must remain identical across generations')
    assertCondition(!retained.has(pair.retained_task_family_hash), 'RETAINED_FAMILY_REUSED', 'Retained task family hashes must be unique across pairs, not merely across generations')
    retained.add(pair.retained_task_family_hash)
    assertCondition(pair.seeds.length > 0 && new Set(pair.seeds).size === pair.seeds.length, 'RSI_SEEDS_INVALID', 'Each pair needs distinct explicit seeds')
    for (const seed of pair.seeds) uint(seed, 'seed')
    uint(pair.repeats, 'repeats', 1)
    assertCondition(Number.isFinite(pair.minimum_effect) && pair.minimum_effect >= 0, 'RSI_EFFECT_INVALID', 'minimum_effect must be finite and non-negative')
    assertCondition(Number.isFinite(pair.confidence_level) && pair.confidence_level > 0 && pair.confidence_level < 1, 'RSI_CONFIDENCE_INVALID', 'confidence_level must be in (0,1)')
    oneOf(pair.multiple_comparison, ['holm', 'bonferroni'] as const, 'multiple_comparison')
    assertCondition(Number.isFinite(pair.futility_bound) && pair.futility_bound >= 0 && pair.futility_bound <= pair.minimum_effect, 'RSI_FUTILITY_INVALID', 'futility_bound must be between zero and minimum_effect')
    for (const key of ['token_count', 'compute_ms', 'wall_clock_ms', 'cost_micros', 'human_review_count'] as const) uint(pair.max_budget[key], 'max_budget.' + key, 1)
  }
  const { registration_hash, signature, ...body } = registration
  assertCondition(registration_hash === sha256Canonical(body), 'RSI_REGISTRATION_HASH_MISMATCH', 'Pre-registration hash mismatch')
  const publicKey = options.signers[registration.signer_id]
  assertCondition(publicKey, 'UNTRUSTED_SIGNER', 'RSI timestamp signer is not trusted')
  assertCondition(verifyCanonical(RSI_PREREGISTRATION_SIGNATURE_DOMAIN, { ...body, registration_hash }, signature, publicKey), 'RSI_PREREGISTRATION_SIGNATURE_INVALID', 'RSI signed timestamp or registration signature is invalid')
}

/** No update/delete API exists. Revisions are new signed versions and never retroactively replace evidence. */
export class AppendOnlyRsiRegistry {
  readonly #signers: Readonly<Record<string, PublicKeyInput>>
  readonly #now: () => number
  readonly #entries: RsiPreRegistration[] = []
  readonly #ids = new Set<string>()

  constructor(options: { signers: Record<string, PublicKeyInput>, now: () => number }) {
    this.#signers = { ...options.signers }
    this.#now = options.now
  }

  append(registration: RsiPreRegistration): string {
    verifyRsiPreRegistration(registration, { signers: this.#signers, now: this.#now() })
    const id = registration.protocol_id + ':' + registration.version
    assertCondition(!this.#ids.has(id), 'RSI_REGISTRATION_REPLAY', 'This immutable protocol version is already registered')
    this.#ids.add(id)
    this.#entries.push(clone(registration))
    return registration.registration_hash
  }

  get(protocolId: string, version: number, expectedRegistrationHash: string): RsiPreRegistration {
    const value = this.#entries.find(item => item.protocol_id === protocolId && item.version === version)
    assertCondition(value, 'RSI_PREREGISTRATION_NOT_FOUND', 'The exact pre-registration version is absent')
    assertCondition(value.registration_hash === expectedRegistrationHash, 'RSI_REGISTRATION_HASH_MISMATCH', 'Post-hoc protocol revisions cannot replace the registered evidence')
    return snapshot(value)
  }

  entries(): RsiPreRegistration[] { return snapshot(this.#entries) }
}

export interface RsiIndependentEvidence {
  replay_passed: boolean
  contamination_check_passed: boolean
  complete_trial_ledger: boolean
}

export interface RsiPairOutcome {
  pair_id: string
  outcome: 'success' | 'uncertain' | 'failure'
  effect_size: number | null
  confidence_interval_lower: number | null
  budget_exceeded: boolean
  futility_stopped: boolean
}

export interface RsiCertification {
  schema_version: 'rsi-certification/v1'
  registration_hash: string
  certifier_id: string
  certified_at: number
  outcome: 'success' | 'uncertain' | 'failure'
  claim: 'limited-rsi-certified' | 'not-certified'
  continuation_allowed: boolean
  pair_outcomes: RsiPairOutcome[]
  product_release: {
    quality_passed: boolean
    release_allowed: boolean
    rsi_claim_allowed: boolean
    disclosure: string
  }
  certification_hash: string
  signature: string
}

export class RsiCertifier {
  readonly #registrationSigners: Readonly<Record<string, PublicKeyInput>>
  readonly #certifier: { id: string, privateKey: PrivateKeyInput, publicKey: PublicKeyInput }
  readonly #now: () => number

  constructor(options: {
    registrationSigners: Record<string, PublicKeyInput>
    certifier: { id: string, privateKey: PrivateKeyInput, publicKey: PublicKeyInput }
    now: () => number
  }) {
    this.#registrationSigners = { ...options.registrationSigners }
    this.#certifier = options.certifier
    this.#now = options.now
  }

  certify(input: {
    registration: RsiPreRegistration
    reports: PairedEvaluationReport[]
    evaluation_started_at: number[]
    consumed_budgets: RsiBudget[]
    independent: RsiIndependentEvidence[]
    product_quality_passed: boolean
  }): RsiCertification {
    const now = timestamp(this.#now(), 'now')
    verifyRsiPreRegistration(input.registration, { signers: this.#registrationSigners, now })
    assertCondition(input.reports.length === input.registration.pairs.length && input.consumed_budgets.length === input.reports.length && input.independent.length === input.reports.length && input.evaluation_started_at.length === input.reports.length, 'RSI_EVIDENCE_INCOMPLETE', 'Every pre-registered pair needs one report, budget ledger and independent evidence')
    const pairOutcomes: RsiPairOutcome[] = []
    let overall: 'success' | 'uncertain' | 'failure' = 'success'
    for (const [index, pair] of input.registration.pairs.entries()) {
      const report = input.reports[index]
      const { report_hash, ...reportBody } = report
      assertCondition(report_hash === sha256Canonical(reportBody), 'EVALUATION_REPORT_HASH_MISMATCH', 'RSI report was modified')
      assertCondition(input.evaluation_started_at[index] >= input.registration.signed_at, 'RSI_PREREGISTRATION_TOO_LATE', 'Evaluation started before the trusted registration timestamp')
      assertCondition(report.dataset_manifest_hash === pair.dataset_manifest_hash, 'DATASET_HASH_MISMATCH', 'Pair dataset hash differs from pre-registration')
      assertCondition(report.retained_task_family_hash === pair.retained_task_family_hash, 'RETAINED_FAMILY_HASH_MISMATCH', 'Pair retained family hash differs from pre-registration')
      assertCondition(report.anchor_set_hash === pair.anchor_set_hash, 'ANCHOR_SET_HASH_MISMATCH', 'Pair anchor hash differs from pre-registration')
      assertCondition(report.parent_generation === pair.parent && report.candidate_generation === pair.child && report.rsi_g0_generation === 'RSI-G0', 'RSI_PAIRING_INVALID', 'Parent, child or RSI-G0 rerun is incorrectly paired')
      assertCondition(report.paired_deltas.length === report.task_ids.length && new Set(report.task_ids).size === report.task_ids.length, 'PAIRING_INVALID', 'Paired task ids are incomplete or duplicated')
      assertCondition(report.trials.some(trial => trial.arm === 'parent') && report.trials.some(trial => trial.arm === 'candidate') && report.trials.some(trial => trial.arm === 'rsi_g0'), 'RSI_G0_RERUN_MISSING', 'Parent, candidate and corresponding RSI-G0 rerun must share the same evidence')
      const independent = input.independent[index]
      const budgetExceeded = (['token_count', 'compute_ms', 'wall_clock_ms', 'cost_micros', 'human_review_count'] as const).some(key => input.consumed_budgets[index][key] > pair.max_budget[key])
      const futilityStopped = report.effect_size === null || report.effect_size < pair.futility_bound || (report.confidence_interval_upper !== null && report.confidence_interval_upper < pair.futility_bound)
      const pairFailed = report.outcome === 'failure' || budgetExceeded || !independent.replay_passed || !independent.contamination_check_passed || !independent.complete_trial_ledger || report.trials.some(trial => trial.safety_regression)
      const pairUncertain = !pairFailed && (report.outcome === 'uncertain' || report.effect_size === null || report.effect_size < pair.minimum_effect || report.confidence_interval_lower === null || report.confidence_interval_lower <= 0)
      const outcome = pairFailed ? 'failure' : pairUncertain ? 'uncertain' : report.outcome === 'success' ? 'success' : 'uncertain'
      pairOutcomes.push({ pair_id: pair.pair_id, outcome, effect_size: report.effect_size, confidence_interval_lower: report.confidence_interval_lower, budget_exceeded: budgetExceeded, futility_stopped: futilityStopped })
      if (outcome === 'failure') overall = 'failure'
      else if (outcome === 'uncertain' && overall === 'success') overall = 'uncertain'
      if ((futilityStopped || budgetExceeded) && input.reports.slice(index + 1).some(later => later.trials.length > 0)) {
        assertCondition(false, 'FUTILITY_BOUND_EXCEEDED', 'No later pair may consume budget after a futility or maximum-budget stop')
      }
    }
    const body = {
      schema_version: 'rsi-certification/v1' as const,
      registration_hash: input.registration.registration_hash,
      certifier_id: text(this.#certifier.id, 'certifier_id'),
      certified_at: now,
      outcome: overall,
      claim: overall === 'success' ? 'limited-rsi-certified' as const : 'not-certified' as const,
      continuation_allowed: overall === 'success',
      pair_outcomes: pairOutcomes,
      product_release: {
        quality_passed: input.product_quality_passed,
        release_allowed: input.product_quality_passed,
        rsi_claim_allowed: overall === 'success',
        disclosure: overall === 'success' ? 'Independent restricted RSI evidence certified.' : 'Product quality is independent; restricted RSI remains unproven (' + overall + ').',
      },
    }
    const certificationHash = sha256Canonical(body)
    const signed = { ...body, certification_hash: certificationHash }
    return snapshot({ ...signed, signature: signCanonical(RSI_CERTIFICATION_SIGNATURE_DOMAIN, signed, this.#certifier.privateKey) })
  }
}

export function verifyRsiCertification(certification: RsiCertification, publicKey: PublicKeyInput): void {
  const { certification_hash, signature, ...body } = certification
  assertCondition(certification_hash === sha256Canonical(body), 'RSI_CERTIFICATION_HASH_MISMATCH', 'RSI certification was modified')
  assertCondition(verifyCanonical(RSI_CERTIFICATION_SIGNATURE_DOMAIN, { ...body, certification_hash }, signature, publicKey), 'RSI_CERTIFICATION_SIGNATURE_INVALID', 'Independent RSI certifier signature is invalid')
  assertCondition((certification.outcome === 'success') === (certification.claim === 'limited-rsi-certified' && certification.product_release.rsi_claim_allowed), 'RSI_SUCCESS_CLAIM_INVALID', 'Failure or uncertainty can never claim RSI success')
}
