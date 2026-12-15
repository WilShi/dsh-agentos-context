import type { EffectManifest, VerificationContext } from '../evidence/effect.ts'
import type { EvolutionService } from './evolution-service.ts'
import { restoreKnownGoodRegistry } from './evolution-service.ts'
import { knownGoodInputFromCandidate, type KnownGoodSigner, type KnownGoodVersion } from './evolution/known-good.ts'
import type { PairedEvaluationReport } from './evolution/evaluation.ts'
import type { RolloutGrant, RolloutManifest, RolloutProof } from './evolution/rollout.ts'
import type { ExperimentSnapshot } from './evolution/experiment.ts'

export interface EvolutionWorkerObservation {
  id: string
  payload?: unknown
}

export interface EvolutionCandidateSpec {
  experimentId: string
  candidateId: string
  manifest: EffectManifest
  parentArtifactDigest: string
}

export interface EvolutionRolloutSpec {
  manifest: RolloutManifest
  grant: RolloutGrant
  verification: VerificationContext
}

export interface EvolutionWorkerDriver {
  generate(observation: EvolutionWorkerObservation): Promise<EvolutionCandidateSpec> | EvolutionCandidateSpec
  compare(input: { candidate: EffectManifest, experiment: ExperimentSnapshot, observation: EvolutionWorkerObservation }): Promise<PairedEvaluationReport> | PairedEvaluationReport
  startRollout(input: { experiment: ExperimentSnapshot, report: PairedEvaluationReport, observation: EvolutionWorkerObservation }): Promise<EvolutionRolloutSpec> | EvolutionRolloutSpec
  observe(input: { experiment: ExperimentSnapshot, manifest: RolloutManifest, grant: RolloutGrant, promotedKnownGood: KnownGoodVersion, observation: EvolutionWorkerObservation }): Promise<RolloutProof> | RolloutProof
}

export interface EvolutionWorkerOptions {
  service: EvolutionService
  signer: KnownGoodSigner
  driver: EvolutionWorkerDriver
  now?: () => number
  intervalMs?: number
  observe?: () => Promise<EvolutionWorkerObservation | null> | EvolutionWorkerObservation | null
  onError?: (error: unknown) => void
  ownsService?: boolean
}

export interface EvolutionWorkerResult {
  status: 'promoted' | 'ready' | 'failed' | 'rolledBack' | 'skipped' | 'disabled'
  experimentId?: string
  reason?: string
}

export class EvolutionWorker {
  private readonly service: EvolutionService
  private readonly signer: KnownGoodSigner
  private readonly driver: EvolutionWorkerDriver
  private readonly now: () => number
  private readonly intervalMs: number
  private readonly observeSource?: EvolutionWorkerOptions['observe']
  private readonly onError?: (error: unknown) => void
  private readonly ownsService: boolean
  private readonly seen = new Set<string>()
  private readonly inFlight = new Set<string>()
  private currentId: string | null = null
  private paused = false
  private safeStopped = false
  private closed = false
  private timer: NodeJS.Timeout | null = null
  private running: Promise<EvolutionWorkerResult> | null = null

  constructor(options: EvolutionWorkerOptions) {
    this.service = options.service
    this.signer = options.signer
    this.driver = options.driver
    this.now = options.now ?? Date.now
    this.intervalMs = Math.max(100, options.intervalMs ?? 5000)
    this.observeSource = options.observe
    this.onError = options.onError
    this.ownsService = options.ownsService === true
    for (const decision of this.service.listDecisions()) {
      const details = decision.details as { observationId?: unknown } | null | undefined
      if (decision.action === 'create-candidate' && typeof details?.observationId === 'string') this.seen.add(details.observationId)
    }
  }

  get pausedState(): boolean { return this.paused || this.safeStopped }

  start(): void {
    if (this.closed || this.safeStopped || this.timer || !this.observeSource) return
    const tick = async () => {
      if (this.closed || this.pausedState) return
      try {
        const observation = await this.observeSource!()
        if (observation) await this.runOnce(observation)
      } catch (error) { this.onError?.(error) }
      if (!this.closed && !this.pausedState) {
        this.timer = setTimeout(tick, this.intervalMs)
        this.timer.unref?.()
      }
    }
    this.timer = setTimeout(tick, 0)
    this.timer.unref?.()
  }

  async pause(): Promise<void> {
    this.paused = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const experiment = this.current()
    if (experiment?.state === 'canary') await this.service.pause({ experimentId: experiment.experiment_id, expectedRevision: experiment.revision, reason: 'worker-pause' })
  }

  async safeStop(): Promise<void> {
    this.safeStopped = true
    await this.pause()
  }

  async resume(): Promise<void> {
    const experiment = this.current()
    this.paused = false
    this.safeStopped = false
    if (experiment?.state === 'paused') await this.service.resume({ experimentId: experiment.experiment_id, expectedRevision: experiment.revision, reason: 'worker-resume' })
    this.start()
  }

  private current(): ExperimentSnapshot | null {
    if (!this.currentId) return null
    return this.service.getSnapshot()?.experiments.find(item => item.experiment_id === this.currentId) ?? null
  }

  private async rollbackCurrent(reason: string): Promise<EvolutionWorkerResult> {
    const experiment = this.current()
    if (!experiment) return { status: 'failed', reason }
    if (['canary', 'paused', 'promoted'].includes(experiment.state)) {
      await this.service.rollback({ experimentId: experiment.experiment_id, expectedRevision: experiment.revision, knownGoodExpectedRevision: this.service.getSnapshot()?.known_good.revision, reason })
      return { status: 'rolledBack', experimentId: experiment.experiment_id, reason }
    }
    return { status: 'failed', experimentId: experiment.experiment_id, reason }
  }

  async runOnce(observation: EvolutionWorkerObservation): Promise<EvolutionWorkerResult> {
    if (this.closed || this.pausedState) return { status: 'disabled', reason: 'worker-paused' }
    if (this.seen.has(observation.id) || this.inFlight.has(observation.id)) return { status: 'skipped', reason: 'duplicate-observation' }
    this.inFlight.add(observation.id)
    let created = false
    try {
      const spec = await this.driver.generate(observation)
      const experiment = await this.service.createCandidate({
        experimentId: spec.experimentId,
        candidateId: spec.candidateId,
        manifest: spec.manifest,
        parentArtifactDigest: spec.parentArtifactDigest,
        details: { observationId: observation.id },
      })
      created = true
      this.currentId = experiment.experiment_id
      this.seen.add(observation.id)
      await this.service.startComparison({ experimentId: experiment.experiment_id, expectedRevision: experiment.revision, reason: 'worker-start-comparison' })
      const comparing = this.current()!
      const report = await this.driver.compare({ candidate: spec.manifest, experiment: comparing, observation })
      const compared = await this.service.completeComparison({ experimentId: comparing.experiment_id, expectedRevision: comparing.revision, report, reason: 'worker-complete-comparison' })
      if (report.outcome !== 'success' || report.product_release_evidence !== true) return { status: 'failed', experimentId: compared.experiment_id, reason: 'evaluation-' + report.outcome }
      const rollout = await this.driver.startRollout({ experiment: compared, report, observation })
      const canary = await this.service.enterCanary({ experimentId: compared.experiment_id, expectedRevision: compared.revision, manifest: rollout.manifest, grant: rollout.grant, verification: rollout.verification, reason: 'worker-enter-canary' })
      const state = this.service.getSnapshot()!
      const registry = restoreKnownGoodRegistry(state, this.signer)
      const promotedKnownGood = registry.promote(knownGoodInputFromCandidate({
        artifact_digest: spec.manifest.artifact_digest,
        known_good_digest: registry.current().known_good_digest,
        effects: spec.manifest.effects,
        dynamic_edges: spec.manifest.dynamic_edges,
        dependency_digests: spec.manifest.dependency_digests,
      }, registry.current()), registry.revision)
      const proof = await this.driver.observe({ experiment: canary, manifest: rollout.manifest, grant: rollout.grant, promotedKnownGood, observation })
      await this.service.promote({ experimentId: canary.experiment_id, expectedRevision: canary.revision, knownGoodExpectedRevision: state.known_good.revision, proof, reason: 'worker-promote' })
      return { status: 'promoted', experimentId: canary.experiment_id }
    } catch (error) {
      this.onError?.(error)
      if (created) return this.rollbackCurrent(error instanceof Error ? error.message : String(error))
      return { status: 'failed', reason: error instanceof Error ? error.message : String(error) }
    } finally {
      this.inFlight.delete(observation.id)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.running) await this.running
    if (this.ownsService) await this.service.close()
  }
}

export function createEvolutionWorker(options: EvolutionWorkerOptions): EvolutionWorker {
  return new EvolutionWorker(options)
}
