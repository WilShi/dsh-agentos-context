import type { EffectManifest } from '../../evidence/effect.ts'
import type { PairedEvaluationReport } from './evaluation.ts'
import { assertCondition, clone, hash, sha256Canonical, snapshot, text, timestamp, uint } from './common.ts'
import type { KnownGoodRegistry } from './known-good.ts'

export const EXPERIMENT_STATES = ['draft', 'comparing', 'ready', 'canary', 'paused', 'promoted', 'rolledBack', 'failed'] as const
export type ExperimentState = typeof EXPERIMENT_STATES[number]

export interface Candidate {
  candidate_id: string
  manifest: EffectManifest
  parent_artifact_digest: string
  created_at: number
}

export interface ExperimentSnapshot {
  experiment_id: string
  candidate: Candidate & { state: ExperimentState }
  state: ExperimentState
  revision: number
  evaluation: PairedEvaluationReport | null
  rollout_manifest_hash: string | null
  rollout_proof: unknown | null
  release: { channel: 'LocalRelease' | 'DistributionRelease', counter: number, manifest_digest: string } | null
  failure_reason: string | null
  known_good_digest: string
  updated_at: number
}

/** Candidate and experiment share one authoritative state, never separate UI interpretations. */
export class EvolutionExperiment {
  readonly #registry: KnownGoodRegistry
  readonly #now: () => number
  readonly #experimentId: string
  readonly #candidate: Candidate
  #state: ExperimentState = 'draft'
  #revision = 1
  #evaluation: PairedEvaluationReport | null = null
  #rolloutManifestHash: string | null = null
  #rolloutProof: unknown | null = null
  #release: ExperimentSnapshot['release'] = null
  #failureReason: string | null = null
  #updatedAt: number

  constructor(input: {
    experiment_id: string
    candidate_id: string
    manifest: EffectManifest
    parent_artifact_digest: string
    registry: KnownGoodRegistry
    now: () => number
  }) {
    this.#experimentId = text(input.experiment_id, 'experiment_id')
    this.#registry = input.registry
    this.#now = input.now
    this.#updatedAt = timestamp(input.now(), 'now')
    this.#candidate = {
      candidate_id: text(input.candidate_id, 'candidate_id'),
      manifest: clone(input.manifest),
      parent_artifact_digest: hash(input.parent_artifact_digest, 'parent_artifact_digest'),
      created_at: this.#updatedAt,
    }
    assertCondition(input.manifest.known_good_digest === input.registry.current().known_good_digest, 'KNOWN_GOOD_BASE_MISMATCH', 'A draft must bind the current active Known-Good')
  }

  get state(): ExperimentState { return this.#state }
  get revision(): number { return this.#revision }
  get candidate(): Candidate { return snapshot(this.#candidate) }
  get registry(): KnownGoodRegistry { return this.#registry }

  snapshot(): ExperimentSnapshot {
    return snapshot({
      experiment_id: this.#experimentId,
      candidate: { ...this.#candidate, state: this.#state },
      state: this.#state,
      revision: this.#revision,
      evaluation: this.#evaluation,
      rollout_manifest_hash: this.#rolloutManifestHash,
      rollout_proof: this.#rolloutProof,
      release: this.#release,
      failure_reason: this.#failureReason,
      known_good_digest: this.#registry.current().known_good_digest,
      updated_at: this.#updatedAt,
    })
  }

  #assertRevision(expectedRevision: number): void {
    uint(expectedRevision, 'expectedRevision')
    assertCondition(expectedRevision === this.#revision, 'REVISION_CONFLICT', 'The experiment changed concurrently', { expectedRevision, actualRevision: this.#revision })
  }

  #assertState(...states: ExperimentState[]): void {
    assertCondition(states.includes(this.#state), 'INVALID_STATE_TRANSITION', 'Cannot perform this action from ' + this.#state, { allowed: states })
  }

  #commit(state: ExperimentState, expectedRevision: number): void {
    this.#assertRevision(expectedRevision)
    this.#state = state
    this.#revision += 1
    this.#updatedAt = timestamp(this.#now(), 'now')
  }

  startComparison(expectedRevision: number): ExperimentSnapshot {
    this.#assertState('draft')
    this.#commit('comparing', expectedRevision)
    return this.snapshot()
  }

  completeComparison(expectedRevision: number, report: PairedEvaluationReport): ExperimentSnapshot {
    this.#assertState('comparing')
    this.#assertRevision(expectedRevision)
    const { report_hash, ...body } = report
    assertCondition(report_hash === sha256Canonical(body), 'EVALUATION_REPORT_HASH_MISMATCH', 'The independent evaluation report was modified')
    assertCondition(report.candidate_artifact_digest === this.#candidate.manifest.artifact_digest, 'EVALUATION_ARTIFACT_MISMATCH', 'Evaluation measured a different candidate')
    assertCondition(report.known_good_digest === this.#registry.current().known_good_digest, 'EVALUATION_KNOWN_GOOD_MISMATCH', 'Evaluation did not use the current Known-Good')
    this.#evaluation = clone(report)
    if (report.outcome === 'success' && report.product_release_evidence) {
      this.#commit('ready', expectedRevision)
    } else {
      this.#failureReason = 'evaluation:' + report.outcome
      this.#commit('failed', expectedRevision)
    }
    return this.snapshot()
  }

  enterCanary(expectedRevision: number, rolloutManifestHash: string): ExperimentSnapshot {
    this.#assertState('ready')
    assertCondition(this.#registry.current().known_good_digest === this.#candidate.manifest.known_good_digest, 'KNOWN_GOOD_BASE_MISMATCH', 'The active Known-Good changed before canary')
    this.#rolloutManifestHash = hash(rolloutManifestHash, 'rollout_manifest_hash')
    this.#commit('canary', expectedRevision)
    return this.snapshot()
  }

  pause(expectedRevision: number): ExperimentSnapshot {
    this.#assertState('canary')
    this.#commit('paused', expectedRevision)
    return this.snapshot()
  }

  resume(expectedRevision: number): ExperimentSnapshot {
    this.#assertState('paused')
    this.#commit('canary', expectedRevision)
    return this.snapshot()
  }

  markPromoted(expectedRevision: number, proof: unknown): ExperimentSnapshot {
    this.#assertState('canary')
    this.#rolloutProof = clone(proof)
    this.#commit('promoted', expectedRevision)
    return this.snapshot()
  }

  rollback(expectedRevision: number): ExperimentSnapshot {
    this.#assertState('canary', 'paused', 'promoted')
    this.#commit('rolledBack', expectedRevision)
    return this.snapshot()
  }

  fail(expectedRevision: number, reason: string): ExperimentSnapshot {
    this.#assertState('draft', 'comparing', 'ready', 'canary', 'paused')
    this.#failureReason = text(reason, 'reason')
    this.#commit('failed', expectedRevision)
    return this.snapshot()
  }

  recordRelease(expectedRevision: number, release: NonNullable<ExperimentSnapshot['release']>): ExperimentSnapshot {
    this.#assertState('promoted')
    hash(release.manifest_digest, 'release.manifest_digest')
    uint(release.counter, 'release.counter', 1)
    this.#release = clone(release)
    this.#commit('promoted', expectedRevision)
    return this.snapshot()
  }
}
