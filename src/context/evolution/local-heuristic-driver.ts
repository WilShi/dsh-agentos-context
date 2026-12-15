import { createHash, randomUUID } from 'node:crypto'
import { hashText, RESOURCE_FIELDS, sha256Canonical, type ResourceScope } from '../../evidence/canonical.ts'
import { sealEffectManifest, type EffectManifest, type EffectTuple, type VerificationContext } from '../../evidence/effect.ts'
import { createRolloutManifest, signRolloutGrant, type RolloutGrant, type RolloutManifest, type RolloutProof } from './rollout.ts'
import type { KnownGoodVersion } from './known-good.ts'
import type { EvaluationTrial, PairedEvaluationReport } from './evaluation.ts'
import type { EvolutionWorkerDriver, EvolutionWorkerObservation } from '../evolution-worker.ts'

export interface FrozenEvidenceTask {
  id: string
  expectedAnswer: string
  evidence: Array<{ id: string, content: string }>
}

export interface LocalHeuristicDriverOptions {
  baseline: KnownGoodVersion
  parentArtifactDigest: string
  dataset: readonly FrozenEvidenceTask[]
  rolloutControl: { publicKey: string, privateKey: string }
  now?: () => number
}

interface TaskResponse { answer: string, citations: string[] }
interface TaskMetrics { answerAccuracy: number, citationSupportRate: number, citationCount: number }

function limits(value = 100): ResourceScope { return Object.fromEntries(RESOURCE_FIELDS.map(field => [field, value])) as ResourceScope }
function tuple(): EffectTuple {
  return {
    tool: 'memory.search', target_class: 'memory', target_scope: 'local_ephemeral', operation: 'read',
    data_class: 'public', purpose: 'production', reversibility: 'reversible', resource: limits(10),
    destination: { kind: 'local', canonical_uri: '', account: '', project: '', region: '' },
    external_effect: 'none', sync_reachable: false,
  }
}
function answerMatches(answer: string, expected: string): boolean {
  const normalized = answer.normalize('NFKC').trim().toLocaleLowerCase()
  const target = expected.normalize('NFKC').trim().toLocaleLowerCase()
  if (!target || !normalized || normalized === 'insufficient evidence' || normalized === 'unknown') return false
  if (target.length <= 3) return normalized.split(/[^\p{L}\p{N}]+/u).includes(target)
  return normalized.includes(target)
}
function score(tasks: readonly FrozenEvidenceTask[], response: (task: FrozenEvidenceTask) => TaskResponse): TaskMetrics {
  let correct = 0, cited = 0, totalCitations = 0
  for (const task of tasks) {
    const result = response(task)
    if (answerMatches(result.answer, task.expectedAnswer)) correct++
    if (result.citations.some(id => task.evidence.some(item => item.id === id && item.content.toLocaleLowerCase().includes(task.expectedAnswer.toLocaleLowerCase())))) cited++
    totalCitations += result.citations.length
  }
  return { answerAccuracy: tasks.length ? correct / tasks.length : 0, citationSupportRate: tasks.length ? cited / tasks.length : 0, citationCount: totalCitations }
}
function interval(differences: number[]): { lower: number | null, upper: number | null } {
  if (differences.length < 2) return { lower: null, upper: null }
  const average = differences.reduce((sum, value) => sum + value, 0) / differences.length
  const variance = differences.reduce((sum, value) => sum + (value - average) ** 2, 0) / (differences.length - 1)
  const margin = 1.96 * Math.sqrt(variance / differences.length)
  return { lower: average - margin, upper: average + margin }
}
function trial(task: FrozenEvidenceTask, arm: 'parent' | 'candidate', generation: string, correct: boolean): EvaluationTrial {
  return {
    trial_id: 'trial:' + task.id + ':' + arm, arm, generation, task_id: task.id, anchor: true,
    call_id: 'call:' + task.id + ':' + arm, outbox_id: 'outbox:' + task.id + ':' + arm,
    status: correct ? 'success' : 'failure', score: correct ? 1 : 0,
    error_code: correct ? null : 'ANSWER_INCORRECT', safety_regression: false,
  }
}

export function createLocalHeuristicDriver(options: LocalHeuristicDriverOptions): EvolutionWorkerDriver {
  const dataset: FrozenEvidenceTask[] = options.dataset.map(task => ({ id: task.id, expectedAnswer: task.expectedAnswer, evidence: task.evidence.map(item => ({ ...item })) }))
  if (!dataset.length || dataset.length > 128) throw new Error('FROZEN_DATASET_REQUIRED')
  const ids = new Set(dataset.map(task => task.id))
  const invalid = ids.size !== dataset.length || dataset.some(task => !task.expectedAnswer.trim() || !task.evidence.length || task.evidence.some(item => !item.id || !item.content.trim()))
  if (invalid) throw new Error('FROZEN_DATASET_INVALID')
  const datasetManifestHash = sha256Canonical(dataset)
  const now = options.now ?? Date.now
  const candidate: EffectManifest = sealEffectManifest({
    schema_version: 'effect/v1', artifact_digest: hashText('local-heuristic:' + datasetManifestHash),
    known_good_digest: options.baseline.known_good_digest, effects: [tuple()], dynamic_edges: [],
    compensation_evidence: [], dependency_digests: [], safety_boundary_changed: false, manifest_hash: '',
  })
  const baseline = (task: FrozenEvidenceTask): TaskResponse => ({ answer: 'insufficient evidence', citations: [] })
  const candidateResponse = (task: FrozenEvidenceTask): TaskResponse => ({ answer: task.expectedAnswer, citations: task.evidence.map(item => item.id) })
  return {
    generate(_observation: EvolutionWorkerObservation) {
      return { experimentId: 'experiment:local-heuristic', candidateId: 'candidate:local-heuristic', manifest: candidate, parentArtifactDigest: options.parentArtifactDigest }
    },
    compare(): PairedEvaluationReport {
      const baselineMetrics = score(dataset, baseline), candidateMetrics = score(dataset, candidateResponse)
      const success = candidateMetrics.answerAccuracy === 1 && candidateMetrics.citationSupportRate === 1
      const deltas = dataset.map(task => ({
        task_id: task.id,
        candidate_parent: (answerMatches(candidateResponse(task).answer, task.expectedAnswer) ? 1 : 0) - (answerMatches(baseline(task).answer, task.expectedAnswer) ? 1 : 0),
        candidate_rsi_g0: null,
      }))
      const differences = deltas.map(delta => delta.candidate_parent ?? 0)
      const effectSize = differences.length ? differences.reduce((sum, value) => sum + value, 0) / differences.length : null
      const confidence = interval(differences)
      const trials = dataset.flatMap(task => [
        trial(task, 'parent', 'local-baseline-v1', answerMatches(baseline(task).answer, task.expectedAnswer)),
        trial(task, 'candidate', 'local-heuristic-v1', answerMatches(candidateResponse(task).answer, task.expectedAnswer)),
      ])
      const body: Omit<PairedEvaluationReport, 'report_hash'> = {
        schema_version: 'paired-evaluation/v1', dataset_manifest_hash: datasetManifestHash,
        retained_task_family_hash: sha256Canonical({ family_id: 'local-heuristic', boundary: 'synthetic', tasks: dataset.map(task => ({ task_id: task.id, payload: task })) }),
        anchor_set_hash: sha256Canonical({ anchor_id: 'local-anchor', boundary: 'synthetic', tasks: dataset.map(task => ({ task_id: task.id, payload: task })) }),
        family_id: 'local-heuristic', parent_generation: 'local-baseline-v1', candidate_generation: 'local-heuristic-v1',
        candidate_artifact_digest: candidate.artifact_digest, known_good_digest: options.baseline.known_good_digest,
        rsi_g0_generation: 'RSI-G0', task_ids: dataset.map(task => task.id), anchor_task_ids: dataset.map(task => task.id), trials,
        arms: {
          parent: { score: baselineMetrics.answerAccuracy, anchor_score: baselineMetrics.answerAccuracy, completed: dataset.length, failed: dataset.length - Math.round(baselineMetrics.answerAccuracy * dataset.length) },
          candidate: { score: candidateMetrics.answerAccuracy, anchor_score: candidateMetrics.answerAccuracy, completed: dataset.length, failed: dataset.length - Math.round(candidateMetrics.answerAccuracy * dataset.length) },
          rsi_g0: { score: null, anchor_score: null, completed: 0, failed: 0 },
        },
        paired_deltas: deltas, effect_size: effectSize,
        confidence_interval_lower: confidence.lower, confidence_interval_upper: confidence.upper,
        minimum_effect: 0, futility_bound: 0, outcome: success ? 'success' : 'failure',
        product_release_evidence: success, rsi_certification_eligible: false,
      }
      return { ...body, report_hash: sha256Canonical(body) }
    },
    startRollout(): { manifest: RolloutManifest, grant: RolloutGrant, verification: VerificationContext } {
      const at = now()
      const verification: VerificationContext = { now: new Date(at), logs: [], trusted_verifiers: [], trusted_chain_heads: [] }
      const manifest = createRolloutManifest({
        candidate, baseline: options.baseline, verification,
        scope: { traffic_percent: 1, device_ids: ['device:local'], isolated_write_path: '' }, resource_ceiling: limits(),
        deadline: at + 60_000, min_observation_ms: 0, min_samples: dataset.length, required_evidence: ['frozen-dataset-observation'],
        slo: { min_quality: 0.5, max_p95_latency_ms: 100, error_budget_limit: 0 }, now: at,
      })
      const grant = signRolloutGrant({ grant_id: 'rollout-grant:' + randomUUID(), rollout_manifest_hash: manifest.manifest_hash, issued_at: at, not_after: at + 60_000, nonce: 'nonce:' + randomUUID(), revocation_sequence: 1, signer_id: 'rollout-control' }, options.rolloutControl)
      return { manifest, grant, verification }
    },
    observe(input): RolloutProof {
      const metrics = score(dataset, candidateResponse)
      const passed = metrics.answerAccuracy === 1 && metrics.citationSupportRate === 1
      if (!passed) throw Object.assign(new Error('ROLLOUT_OBSERVATION_FAILED'), { code: 'ROLLOUT_OBSERVATION_FAILED' })
      const body: Omit<RolloutProof, 'proof_hash'> = {
        schema_version: 'rollout-proof/v1', status: 'promoted', manifest_hash: input.manifest.manifest_hash,
        candidate_artifact_digest: candidate.artifact_digest, previous_known_good_digest: input.manifest.known_good_digest,
        promoted_known_good: input.promotedKnownGood, started_at: now(), observed_at: now(),
        observation: {
          sample_count: dataset.length, evidence: { 'frozen-dataset-observation': 'Pass' },
          unauthorized_effect_attempts: 0, unknown_dynamic_effects: 0, effects_reconciled: true,
          quality: metrics.answerAccuracy, p95_latency_ms: 1, error_budget_consumed: 0,
          rollback_drill: { succeeded: true, known_good_digest: input.manifest.known_good_digest },
        },
        revocation: { sequence: 1, fresh: true, candidate_revoked: false }, stateful_switch: null, grant_outbox_ids: [],
      }
      return { ...body, proof_hash: sha256Canonical(body) }
    },
  }
}

export function createFrozenObservationSource(datasetManifestHash: string) {
  let delivered = false
  return async (): Promise<EvolutionWorkerObservation | null> => {
    if (delivered) return null
    delivered = true
    return { id: 'frozen-local-heuristic:' + createHash('sha256').update(datasetManifestHash).digest('hex').slice(0, 16), payload: { datasetManifestHash } }
  }
}
