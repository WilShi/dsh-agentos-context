import { randomUUID } from 'node:crypto'
import {
  PersistentEvolutionStore,
  type EvolutionDecision,
  type EvolutionExperimentSummary,
  type EvolutionLocalWriter,
  type EvolutionPersistentState,
  type EvolutionReleaseRecord,
  type KnownGoodState,
} from './evolution-store.ts'
import {
  assertCondition,
  assertNotExpired,
  clone,
  sha256Canonical,
  timestamp,
  uint,
  type PublicKeyInput,
} from './evolution/common.ts'
import { EvolutionExperiment, type ExperimentSnapshot, type ExperimentState } from './evolution/experiment.ts'
import {
  KnownGoodRegistry,
  knownGoodInputFromCandidate,
  verifyKnownGoodPointer,
  type KnownGoodInput,
  type KnownGoodSigner,
  type KnownGoodVersion,
} from './evolution/known-good.ts'
import {
  verifyRolloutGrant,
  verifyRolloutManifest,
  verifyRolloutProof,
  type RevocationStatus,
  type RolloutGrant,
  type RolloutManifest,
  type RolloutProof,
} from './evolution/rollout.ts'
import { releaseManifestDigest } from './evolution/release.ts'
import type { VerificationContext } from '../evidence/effect.ts'
import type { PairedEvaluationReport } from './evolution/evaluation.ts'
import type { RsiCertification, RsiPreRegistration } from './evolution/rsi.ts'

export interface EvolutionServiceOptions {
  store: PersistentEvolutionStore
  /** An externally coordinated writer is not owned unless ownsWriter is true. */
  writer?: EvolutionLocalWriter
  signer: KnownGoodSigner
  now?: () => number
  ownsWriter?: boolean
  actor?: string
  storeId?: string
  initialKnownGood?: KnownGoodInput
  rolloutSigners?: Readonly<Record<string, PublicKeyInput>>
  revocationSequence?: () => number
  revocationStatus?: (candidateArtifactDigest: string) => RevocationStatus
  isDigestRevoked?: (digest: string) => boolean
}

export interface EvolutionDecisionOptions {
  actor?: string
  reason?: string
  commandId?: string
  details?: unknown
}

export interface CreateCandidateInput extends EvolutionDecisionOptions {
  experimentId: string
  candidateId: string
  manifest: EvolutionExperiment['candidate']['manifest']
  parentArtifactDigest: string
  storeId?: string
  /** Required only when this candidate initializes an absent store. */
  knownGood?: KnownGoodInput
}

export interface ExperimentActionInput extends EvolutionDecisionOptions {
  experimentId: string
  expectedRevision: number
}

export interface CompleteComparisonInput extends ExperimentActionInput {
  report: PairedEvaluationReport
}

export interface StartRolloutInput extends ExperimentActionInput {
  manifest: RolloutManifest
  grant: RolloutGrant
  verification: VerificationContext
}

export interface PromoteInput extends ExperimentActionInput {
  knownGoodExpectedRevision: number
  proof: RolloutProof
}

export interface RollbackInput extends ExperimentActionInput {
  /** Required after promotion; also required when changing a pre-promotion active pointer. */
  knownGoodExpectedRevision?: number
  targetDigest?: string
}

export interface RecordReleaseInput extends ExperimentActionInput {
  manifest: EvolutionReleaseRecord['manifest']
  evaluation?: EvolutionReleaseRecord['evaluation']
  recordedAt?: number
}

export interface RecordRsiRegistrationInput extends EvolutionDecisionOptions {
  registration: RsiPreRegistration
}

export interface RecordRsiCertificationInput extends EvolutionDecisionOptions {
  certification: RsiCertification
}

export interface EvolutionService {
  listExperiments(): EvolutionExperimentSummary[]
  listDecisions(experimentId?: string): EvolutionDecision[]
  getSnapshot(): EvolutionPersistentState | null
  createCandidate(input: CreateCandidateInput): ExperimentSnapshot
  startComparison(input: ExperimentActionInput): ExperimentSnapshot
  completeComparison(input: CompleteComparisonInput): ExperimentSnapshot
  enterCanary(input: StartRolloutInput): ExperimentSnapshot
  startRollout(input: StartRolloutInput): ExperimentSnapshot
  pause(input: ExperimentActionInput): ExperimentSnapshot
  resume(input: ExperimentActionInput): ExperimentSnapshot
  promote(input: PromoteInput): ExperimentSnapshot
  recordRelease(input: RecordReleaseInput): ExperimentSnapshot
  rollback(input: RollbackInput): ExperimentSnapshot
  recordRsiRegistration(input: RecordRsiRegistrationInput): EvolutionPersistentState
  recordRsiCertification(input: RecordRsiCertificationInput): EvolutionPersistentState
  close(): Promise<void>
}

const same = (left: unknown, right: unknown): boolean => sha256Canonical(left) === sha256Canonical(right)

function knownGoodInput(pointer: KnownGoodVersion, baselineDigest: string): KnownGoodInput {
  return {
    artifact_digest: pointer.artifact_digest,
    known_good_digest: baselineDigest,
    effects: clone(pointer.effects),
    dynamic_edges: clone(pointer.dynamic_edges),
    approved_dependency_digests: clone(pointer.approved_dependency_digests),
  }
}

function knownGoodState(registry: KnownGoodRegistry): KnownGoodState {
  return {
    revision: registry.revision,
    current_digest: registry.current().known_good_digest,
    history: registry.history(),
  }
}

/**
 * Rebuild the aggregate by replaying its signed history and require byte-equivalent
 * canonical pointers. A service key can never silently replace persisted history.
 */
function restoreRegistry(state: EvolutionPersistentState, signer: KnownGoodSigner): KnownGoodRegistry {
  const history = state.known_good.history
  assertCondition(history.length > 0, 'KNOWN_GOOD_HISTORY_REQUIRED', 'Known-Good history is required')
  const registry = new KnownGoodRegistry(knownGoodInput(history[0], ''), signer)
  assertCondition(same(registry.current(), history[0]), 'KNOWN_GOOD_RESTORE_MISMATCH', 'The service signer cannot reproduce the persisted genesis pointer')
  for (const pointer of history.slice(1)) {
    if (pointer.reason === 'promotion') {
      registry.promote(knownGoodInput(pointer, registry.current().known_good_digest), registry.revision)
    } else {
      assertCondition(pointer.reason === 'rollback', 'KNOWN_GOOD_CHAIN_REGRESSION', 'Only promotion and rollback can follow genesis')
      const target = [...registry.history()].reverse().find(candidate =>
        candidate.artifact_digest === pointer.artifact_digest &&
        same(candidate.effects, pointer.effects) &&
        same(candidate.dynamic_edges, pointer.dynamic_edges) &&
        same(candidate.approved_dependency_digests, pointer.approved_dependency_digests))
      assertCondition(target, 'ROLLBACK_POINT_NOT_FOUND', 'The historical rollback target cannot be restored')
      registry.rollback(registry.revision, target.known_good_digest)
    }
    assertCondition(same(registry.current(), pointer), 'KNOWN_GOOD_RESTORE_MISMATCH', 'The service signer cannot reproduce a persisted Known-Good transition')
  }
  assertCondition(same(registry.history(), history), 'KNOWN_GOOD_RESTORE_MISMATCH', 'Restored Known-Good history differs from persistent state')
  return registry
}

function requireState(state: EvolutionPersistentState | null): EvolutionPersistentState {
  assertCondition(state, 'EVOLUTION_STORE_NOT_FOUND', 'Create a candidate before using the evolution service')
  return state
}

function experimentIndex(state: EvolutionPersistentState, experimentId: string): number {
  const index = state.experiments.findIndex(item => item.experiment_id === experimentId)
  assertCondition(index >= 0, 'EXPERIMENT_NOT_FOUND', 'Evolution experiment was not found', { experimentId })
  return index
}

function assertRevision(experiment: ExperimentSnapshot, expectedRevision: number): void {
  uint(expectedRevision, 'expectedRevision')
  assertCondition(experiment.revision === expectedRevision, 'REVISION_CONFLICT', 'The experiment changed concurrently', {
    expectedRevision,
    actualRevision: experiment.revision,
  })
}

function assertState(experiment: ExperimentSnapshot, ...allowed: ExperimentState[]): void {
  assertCondition(allowed.includes(experiment.state), 'INVALID_STATE_TRANSITION', 'Cannot perform this action from ' + experiment.state, { allowed })
}

function transition(
  experiment: ExperimentSnapshot,
  input: ExperimentActionInput,
  state: ExperimentState,
  at: number,
  changes: Partial<ExperimentSnapshot> = {},
): ExperimentSnapshot {
  assertRevision(experiment, input.expectedRevision)
  return {
    ...clone(experiment),
    ...changes,
    state,
    candidate: { ...clone(experiment.candidate), state },
    revision: experiment.revision + 1,
    updated_at: at,
  }
}

function validateProof(proof: RolloutProof, experiment: ExperimentSnapshot, rollout: EvolutionPersistentState['rollouts'][number], publicKey: PublicKeyInput, at: number): void {
  assertCondition(proof && typeof proof === 'object', 'ROLLOUT_PROOF_REQUIRED', 'A RolloutProof is required for promotion')
  const { manifest, grant } = rollout
  verifyRolloutProof(proof, {
    candidateArtifactDigest: experiment.candidate.manifest.artifact_digest,
    currentKnownGoodDigest: proof.promoted_known_good.known_good_digest,
    knownGoodPublicKey: publicKey,
  })
  verifyKnownGoodPointer(proof.promoted_known_good, publicKey)
  assertCondition(proof.manifest_hash === manifest.manifest_hash, 'ROLLOUT_PROOF_BINDING_MISMATCH', 'RolloutProof belongs to another RolloutManifest')
  assertCondition(proof.previous_known_good_digest === manifest.known_good_digest, 'ROLLOUT_PROOF_KNOWN_GOOD_MISMATCH', 'RolloutProof has the wrong Known-Good baseline')
  assertCondition(proof.started_at >= grant.issued_at && proof.observed_at >= proof.started_at && proof.observed_at <= at, 'ROLLOUT_PROOF_TIME_INVALID', 'RolloutProof observation time is invalid')
  assertCondition(proof.observed_at - proof.started_at >= manifest.min_observation_ms, 'OBSERVATION_WINDOW_INCOMPLETE', 'Minimum observation window has not elapsed')
  assertNotExpired(manifest.deadline, proof.observed_at, 'ROLLOUT_DEADLINE_EXCEEDED')
  assertNotExpired(grant.not_after, proof.observed_at)
  const observation = proof.observation
  assertCondition(observation.sample_count >= manifest.min_samples, 'ROLLOUT_SAMPLE_SIZE_INSUFFICIENT', 'Minimum rollout sample size has not been reached')
  for (const id of manifest.required_evidence) assertCondition(observation.evidence[id] === 'Pass', 'ROLLOUT_EVIDENCE_NOT_PASSED', 'Required evidence is not Pass: ' + id)
  assertCondition(observation.unauthorized_effect_attempts === 0, 'UNAUTHORIZED_EFFECT_ATTEMPT', 'Any unauthorized effect attempt blocks promotion')
  assertCondition(observation.unknown_dynamic_effects === 0, 'UNKNOWN_DYNAMIC_EFFECT', 'Unknown dynamic effects block promotion')
  assertCondition(observation.effects_reconciled, 'EFFECT_RECONCILIATION_REQUIRED', 'Actual effect reconciliation is incomplete')
  assertCondition(observation.quality >= manifest.slo.min_quality, 'SLO_QUALITY_FAILED', 'Quality SLO is not met')
  assertCondition(observation.p95_latency_ms <= manifest.slo.max_p95_latency_ms, 'SLO_LATENCY_FAILED', 'Latency SLO is not met')
  assertCondition(observation.error_budget_consumed <= manifest.slo.error_budget_limit, 'ERROR_BUDGET_EXHAUSTED', 'Rollout error budget is exhausted')
  assertCondition(observation.rollback_drill.succeeded && observation.rollback_drill.known_good_digest === manifest.rollback_known_good_digest, 'ROLLBACK_DRILL_REQUIRED', 'A successful drill to the exact Known-Good is required')
  if (manifest.write_class === 'STATEFUL_WRITE') assertCondition(proof.stateful_switch !== null, 'STATEFUL_SWITCH_REQUIRED', 'Stateful switch evidence is required')
  else assertCondition(proof.stateful_switch === null, 'UNEXPECTED_STATEFUL_SWITCH', 'This WriteClass cannot use stateful switch evidence')
  assertCondition(proof.revocation.fresh && !proof.revocation.candidate_revoked, 'CANDIDATE_REVOKED', 'A revoked candidate or stale revocation feed cannot promote')
  assertCondition(proof.revocation.sequence >= grant.revocation_sequence, 'REVOCATION_SEQUENCE_REGRESSION', 'RolloutProof revocation sequence is stale')
}

export function createEvolutionService(options: EvolutionServiceOptions): EvolutionService {
  assertCondition(options && options.store && options.signer, 'INVALID_INPUT', 'store and signer are required')
  const store = options.store
  const signer = options.signer
  const now = options.now ?? Date.now
  const ownsWriter = options.ownsWriter ?? false
  const isDigestRevoked = options.isDigestRevoked ?? (() => false)
  let closed = false

  const assertOpen = (): void => assertCondition(!closed, 'EVOLUTION_SERVICE_CLOSED', 'EvolutionService is closed')
  const at = (_input: EvolutionDecisionOptions): number => timestamp(now(), 'now')
  const load = (): EvolutionPersistentState | null => {
    assertOpen()
    const state = store.load()
    if (state) restoreRegistry(state, signer)
    return state
  }
  const commandId = (input: EvolutionDecisionOptions): string => input.commandId ?? 'evolution:' + randomUUID()
  const decision = (action: string, input: EvolutionDecisionOptions, time: number) => ({
    action,
    actor: input.actor ?? options.actor ?? 'evolution-service',
    reason: input.reason ?? action,
    at: time,
    details: input.details === undefined ? null : clone(input.details),
  })
  const save = (state: EvolutionPersistentState, action: string, input: EvolutionDecisionOptions, time: number): EvolutionPersistentState =>
    store.save(state, {
      expectedRevision: state.revision,
      commandId: commandId(input),
      decision: decision(action, input, time),
    })
  const saveExperiment = (
    state: EvolutionPersistentState,
    index: number,
    experiment: ExperimentSnapshot,
    action: string,
    input: ExperimentActionInput,
    time: number,
    mutate?: (next: EvolutionPersistentState) => void,
  ): ExperimentSnapshot => {
    const next = clone(state)
    next.experiments[index] = experiment
    mutate?.(next)
    const saved = save(next, action, input, time)
    return saved.experiments[index]
  }
  const rolloutIndex = (state: EvolutionPersistentState, experimentId: string): number => {
    const index = state.rollouts.findIndex(item => item.experiment_id === experimentId)
    assertCondition(index >= 0, 'ROLLOUT_RECORD_REQUIRED', 'Start a persisted rollout before this action')
    return index
  }

  // Fail fast on corrupt history or a signer that does not control the restored chain.
  if (store.load()) load()

  return {
    listExperiments() {
      assertOpen()
      return store.list()
    },
    listDecisions(experimentId?: string) {
      assertOpen()
      return store.decisionHistory(experimentId)
    },
    getSnapshot() {
      return load()
    },
    createCandidate(input) {
      assertOpen()
      const existing = load()
      const time = at(input)
      if (existing === null) {
        const initial = input.knownGood ?? options.initialKnownGood
        assertCondition(initial, 'KNOWN_GOOD_GENESIS_REQUIRED', 'Signed Known-Good genesis input is required to initialize an empty store')
        const registry = new KnownGoodRegistry(initial, signer)
        assertCondition(input.parentArtifactDigest === registry.current().artifact_digest, 'KNOWN_GOOD_BASE_MISMATCH', 'A candidate must start from the current Known-Good artifact')
        const experiment = new EvolutionExperiment({
          experiment_id: input.experimentId,
          candidate_id: input.candidateId,
          manifest: input.manifest,
          parent_artifact_digest: input.parentArtifactDigest,
          registry,
          now: () => time,
        }).snapshot()
        const created = store.create({
          store_id: input.storeId ?? options.storeId,
          experiments: [experiment],
          known_good: knownGoodState(registry),
        }, {
          commandId: commandId(input),
          decision: decision('create-candidate', input, time),
        })
        return created.experiments[0]
      }
      const registry = restoreRegistry(existing, signer)
      assertCondition(input.parentArtifactDigest === registry.current().artifact_digest, 'KNOWN_GOOD_BASE_MISMATCH', 'A candidate must start from the current Known-Good artifact')
      const experiment = new EvolutionExperiment({
        experiment_id: input.experimentId,
        candidate_id: input.candidateId,
        manifest: input.manifest,
        parent_artifact_digest: input.parentArtifactDigest,
        registry,
        now: () => time,
      }).snapshot()
      const next = clone(existing)
      next.experiments.push(experiment)
      const saved = save(next, 'create-candidate', input, time)
      return saved.experiments[saved.experiments.length - 1]
    },
    startComparison(input) {
      const state = requireState(load())
      const index = experimentIndex(state, input.experimentId)
      const current = state.experiments[index]
      assertState(current, 'draft')
      const time = at(input)
      return saveExperiment(state, index, transition(current, input, 'comparing', time), 'start-comparison', input, time)
    },
    completeComparison(input) {
      const state = requireState(load())
      const index = experimentIndex(state, input.experimentId)
      const current = state.experiments[index]
      assertState(current, 'comparing')
      const time = at(input)
      assertCondition(input.report && typeof input.report === 'object', 'EVALUATION_REPORT_REQUIRED', 'A paired evaluation report is required')
      const { report_hash, ...body } = input.report
      assertCondition(report_hash === sha256Canonical(body), 'EVALUATION_REPORT_HASH_MISMATCH', 'The evaluation report was modified')
      assertCondition(input.report.candidate_artifact_digest === current.candidate.manifest.artifact_digest, 'EVALUATION_ARTIFACT_MISMATCH', 'Evaluation measured a different candidate')
      assertCondition(input.report.known_good_digest === current.candidate.manifest.known_good_digest, 'EVALUATION_KNOWN_GOOD_MISMATCH', 'Evaluation used another Known-Good baseline')
      const successful = input.report.outcome === 'success' && input.report.product_release_evidence
      const next = transition(current, input, successful ? 'ready' : 'failed', time, {
        evaluation: clone(input.report),
        failure_reason: successful ? null : 'evaluation:' + input.report.outcome,
      })
      return saveExperiment(state, index, next, 'complete-comparison', input, time)
    },
    enterCanary(input) {
      const state = requireState(load())
      const index = experimentIndex(state, input.experimentId)
      const current = state.experiments[index]
      assertState(current, 'ready')
      assertCondition(input.manifest && input.grant && input.verification, 'ROLLOUT_EVIDENCE_REQUIRED', 'RolloutManifest, Grant and VerificationContext are required')
      assertCondition(!state.rollouts.some(item => item.experiment_id === input.experimentId), 'ROLLOUT_REPLAY', 'Only one rollout is allowed per experiment')
      const registry = restoreRegistry(state, signer)
      const time = at(input)
      verifyRolloutManifest(input.manifest, current.candidate.manifest, registry.current(), input.verification)
      if (options.rolloutSigners) verifyRolloutGrant(input.grant, input.manifest, time, options.revocationSequence?.() ?? 0, options.rolloutSigners)
      else {
        assertCondition(input.grant.rollout_manifest_hash === input.manifest.manifest_hash, 'ROLLOUT_GRANT_BINDING_MISMATCH', 'RolloutGrant belongs to another manifest')
        assertCondition(input.grant.issued_at <= time && input.grant.issued_at < input.grant.not_after, 'GRANT_TIME_INVALID', 'RolloutGrant timestamps are invalid')
        assertNotExpired(input.grant.not_after, time)
      }
      const updated = transition(current, input, 'canary', time, { rollout_manifest_hash: input.manifest.manifest_hash })
      return saveExperiment(state, index, updated, 'start-rollout', input, time, next => {
        next.rollouts.push({ experiment_id: input.experimentId, manifest: clone(input.manifest), grant: clone(input.grant), proof: null })
      })
    },
    startRollout(input) {
      return this.enterCanary(input)
    },
    pause(input) {
      const state = requireState(load())
      const index = experimentIndex(state, input.experimentId)
      const current = state.experiments[index]
      assertState(current, 'canary')
      rolloutIndex(state, input.experimentId)
      const time = at(input)
      return saveExperiment(state, index, transition(current, input, 'paused', time), 'pause-rollout', input, time)
    },
    resume(input) {
      const state = requireState(load())
      const index = experimentIndex(state, input.experimentId)
      const current = state.experiments[index]
      assertState(current, 'paused')
      const rollout = state.rollouts[rolloutIndex(state, input.experimentId)]
      const time = at(input)
      assertNotExpired(rollout.grant.not_after, time)
      assertNotExpired(rollout.manifest.deadline, time, 'ROLLOUT_DEADLINE_EXCEEDED')
      if (options.revocationStatus) {
        const status = options.revocationStatus(current.candidate.manifest.artifact_digest)
        assertCondition(status.fresh && !status.candidate_revoked, 'CANDIDATE_REVOKED', 'A revoked candidate or stale revocation feed cannot resume')
      }
      return saveExperiment(state, index, transition(current, input, 'canary', time), 'resume-rollout', input, time)
    },
    promote(input) {
      const state = requireState(load())
      const index = experimentIndex(state, input.experimentId)
      const current = state.experiments[index]
      assertState(current, 'canary')
      assertRevision(current, input.expectedRevision)
      const rIndex = rolloutIndex(state, input.experimentId)
      const time = at(input)
      validateProof(input.proof, current, state.rollouts[rIndex], signer.publicKey, time)
      if (options.revocationStatus) {
        const status = options.revocationStatus(current.candidate.manifest.artifact_digest)
        assertCondition(status.fresh && !status.candidate_revoked, 'CANDIDATE_REVOKED', 'A revoked candidate or stale revocation feed cannot promote')
        const currentSequence = options.revocationSequence?.() ?? 0
        assertCondition(input.proof.revocation.sequence >= currentSequence, 'REVOCATION_SEQUENCE_REGRESSION', 'RolloutProof revocation sequence is older than the live feed')
      }
      assertCondition(input.knownGoodExpectedRevision !== undefined, 'EXPECTED_REVISION_REQUIRED', 'Known-Good expectedRevision is required')
      const registry = restoreRegistry(state, signer)
      const baseline = registry.history().find(item => item.known_good_digest === current.candidate.manifest.known_good_digest)
      assertCondition(baseline, 'KNOWN_GOOD_BASE_NOT_FOUND', 'Candidate baseline is absent from Known-Good history')
      const promoted = registry.promote(knownGoodInputFromCandidate(current.candidate.manifest, baseline), input.knownGoodExpectedRevision)
      assertCondition(same(promoted, input.proof.promoted_known_good), 'KNOWN_GOOD_PROMOTION_MISMATCH', 'RolloutProof does not bind the service-signed Known-Good promotion')
      const updated = transition(current, input, 'promoted', time, {
        rollout_proof: clone(input.proof),
        known_good_digest: promoted.known_good_digest,
      })
      return saveExperiment(state, index, updated, 'promote', input, time, next => {
        next.known_good = knownGoodState(registry)
        next.rollouts[rIndex].proof = clone(input.proof)
      })
    },
    recordRelease(input) {
      const state = requireState(load())
      const index = experimentIndex(state, input.experimentId)
      const current = state.experiments[index]
      assertState(current, 'promoted')
      const time = at(input)
      assertCondition(input.manifest && typeof input.manifest === 'object', 'RELEASE_MANIFEST_REQUIRED', 'A signed ReleaseManifest is required')
      assertCondition(input.manifest.candidate_artifact_digest === current.candidate.manifest.artifact_digest, 'RELEASE_ARTIFACT_MISMATCH', 'Release candidate does not match the experiment')
      assertCondition(input.manifest.issued_at <= time, 'RELEASE_TIME_INVALID', 'Release was issued in the future')
      assertNotExpired(input.manifest.not_after, time, 'RELEASE_EXPIRED')
      const digest = releaseManifestDigest(input.manifest)
      const updated = transition(current, input, 'promoted', time, {
        release: { channel: input.manifest.channel, counter: input.manifest.release_counter, manifest_digest: digest },
      })
      // RSI success is deliberately not a product-release gate. Signed release
      // evidence stands on its own even when RSI failed or remains uncertain.
      return saveExperiment(state, index, updated, 'record-release', input, time, next => {
        const recordedAt = timestamp(input.recordedAt ?? time, 'recorded_at')
        assertCondition(recordedAt <= time, 'RELEASE_TIME_INVALID', 'Release recording time cannot be in the future')
        next.releases.push({
          experiment_id: input.experimentId,
          manifest: clone(input.manifest),
          evaluation: clone(input.evaluation ?? null),
          recorded_at: recordedAt,
        })
      })
    },
    rollback(input) {
      const state = requireState(load())
      const index = experimentIndex(state, input.experimentId)
      const current = state.experiments[index]
      assertState(current, 'canary', 'paused', 'promoted')
      assertRevision(current, input.expectedRevision)
      const rIndex = rolloutIndex(state, input.experimentId)
      const registry = restoreRegistry(state, signer)
      const time = at(input)
      const wasPromoted = current.state === 'promoted'
      let targetDigest = input.targetDigest
      if (wasPromoted && targetDigest === undefined) {
        targetDigest = registry.history().filter(item => item.known_good_digest !== registry.current().known_good_digest).at(-1)?.known_good_digest
        assertCondition(targetDigest, 'ROLLBACK_POINT_NOT_FOUND', 'No historical Known-Good rollback point exists')
      }
      if (!wasPromoted && targetDigest === undefined) targetDigest = state.rollouts[rIndex].manifest.rollback_known_good_digest
      if (targetDigest !== undefined) {
        const target = state.known_good.history.find(item => item.known_good_digest === targetDigest)
        assertCondition(target, 'ROLLBACK_POINT_NOT_FOUND', 'Rollback target is not in Known-Good history')
        assertCondition(!target.revoked && !isDigestRevoked(target.known_good_digest) && !isDigestRevoked(target.artifact_digest), 'ROLLBACK_POINT_REVOKED', 'A revoked Known-Good cannot be restored')
      }
      const changesPointer = wasPromoted || targetDigest !== registry.current().known_good_digest
      if (changesPointer) {
        assertCondition(input.knownGoodExpectedRevision !== undefined, 'EXPECTED_REVISION_REQUIRED', 'Known-Good expectedRevision is required when changing the active pointer')
        registry.rollback(input.knownGoodExpectedRevision!, targetDigest, isDigestRevoked)
      }
      const activeDigest = registry.current().known_good_digest
      const updated = transition(current, input, 'rolledBack', time, { known_good_digest: activeDigest })
      return saveExperiment(state, index, updated, 'rollback', input, time, next => {
        if (changesPointer) next.known_good = knownGoodState(registry)
      })
    },
    recordRsiRegistration(input) {
      const state = requireState(load())
      const time = at(input)
      const next = clone(state)
      next.rsi.registrations.push(clone(input.registration))
      return save(next, 'record-rsi-registration', input, time)
    },
    recordRsiCertification(input) {
      const state = requireState(load())
      const time = at(input)
      const next = clone(state)
      next.rsi.certifications.push(clone(input.certification))
      return save(next, 'record-rsi-certification', input, time)
    },
    async close() {
      if (closed) return
      closed = true
      if (ownsWriter) await (options.writer ?? store.writer).close?.()
      else await store.close()
    },
  }
}

export { restoreRegistry as restoreKnownGoodRegistry }
