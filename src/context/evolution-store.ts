import { createLocalWriter, LocalWriterError } from './local-writer.js'
import { manifestHash, validateEffectManifest } from '../evidence/effect.ts'
import {
  EvolutionError,
  assertCondition,
  exactFields,
  fail,
  hash,
  oneOf,
  record,
  sha256Canonical,
  snapshot,
  text,
  timestamp,
  uint,
  type PublicKeyInput,
} from './evolution/common.ts'
import { EXPERIMENT_STATES, type ExperimentSnapshot, type ExperimentState } from './evolution/experiment.ts'
import type { PairedEvaluationReport } from './evolution/evaluation.ts'
import { verifyKnownGoodPointer, type KnownGoodVersion } from './evolution/known-good.ts'
import {
  verifyRolloutGrant,
  verifyRolloutProof,
  type RolloutGrant,
  type RolloutManifest,
  type RolloutProof,
} from './evolution/rollout.ts'
import {
  RELEASE_SIGNATURE_DOMAIN,
  releaseManifestDigest,
  verifyReleaseEvaluationReport,
  verifyReleaseManifest,
  type ReleaseEvaluationReport,
  type ReleaseManifest,
} from './evolution/release.ts'
import { verifyCanonical } from './evolution/common.ts'
import {
  verifyRsiCertification,
  verifyRsiPreRegistration,
  type RsiCertification,
  type RsiPreRegistration,
} from './evolution/rsi.ts'

export const EVOLUTION_STORE_SCHEMA = 'evolution-store/v1'
export const EVOLUTION_WRITER_COMMAND = 'evolution.snapshot.save'

export interface SqliteDatabase {
  transaction<T>(work: () => T): T
  exec(sql: string): unknown
  get(sql: string, ...params: unknown[]): any
  all(sql: string, ...params: unknown[]): any[]
  run(sql: string, ...params: unknown[]): any
}

export interface EvolutionLocalWriter {
  database: SqliteDatabase
  dispatchSync(command: Record<string, unknown>): unknown
  close?(): Promise<void> | void
}

export interface KnownGoodState {
  revision: number
  current_digest: string
  history: KnownGoodVersion[]
}

export interface EvolutionRolloutRecord {
  experiment_id: string
  manifest: RolloutManifest
  grant: RolloutGrant
  proof: RolloutProof | null
}

export interface EvolutionReleaseRecord {
  experiment_id: string
  manifest: ReleaseManifest
  evaluation: ReleaseEvaluationReport | null
  recorded_at: number
}

export interface EvolutionRsiState {
  registrations: RsiPreRegistration[]
  certifications: RsiCertification[]
}

export interface EvolutionDecision {
  decision_id: string
  experiment_id: string | null
  action: string
  from_state: ExperimentState | null
  to_state: ExperimentState | null
  expected_revision: number
  resulting_revision: number
  actor: string
  reason: string
  at: number
  details: unknown
}

export interface EvolutionPersistentState {
  schema_version: typeof EVOLUTION_STORE_SCHEMA
  store_id: string
  /** Optimistic revision for the whole synchronous snapshot. */
  revision: number
  experiments: ExperimentSnapshot[]
  known_good: KnownGoodState
  rollouts: EvolutionRolloutRecord[]
  releases: EvolutionReleaseRecord[]
  decisions: EvolutionDecision[]
  rsi: EvolutionRsiState
}

export interface EvolutionCreateInput {
  store_id?: string
  experiments: ExperimentSnapshot[]
  known_good: KnownGoodState
  rsi?: EvolutionRsiState
}

export interface EvolutionDecisionInput {
  decision_id?: string
  experiment_id?: string | null
  action: string
  actor: string
  reason: string
  at?: number
  details?: unknown
}

export interface EvolutionSaveOptions {
  expectedRevision: number
  commandId?: string
  decision: EvolutionDecisionInput
}

export interface EvolutionCreateOptions {
  commandId?: string
  decision?: Partial<EvolutionDecisionInput>
}

export interface EvolutionVerificationOptions {
  knownGoodPublicKey: PublicKeyInput
  rolloutSigners?: Readonly<Record<string, PublicKeyInput>>
  releaseSigners?: Readonly<Record<string, PublicKeyInput>>
  releaseEvaluators?: Readonly<Record<string, PublicKeyInput>>
  rsiRegistrationSigners?: Readonly<Record<string, PublicKeyInput>>
  rsiCertifiers?: Readonly<Record<string, PublicKeyInput>>
  now?: () => number
}

export interface PersistentEvolutionStoreOptions extends EvolutionVerificationOptions {
  database?: SqliteDatabase
  writer?: EvolutionLocalWriter
  writerId?: string
  incarnationId?: string
  leaseMs?: number
}

export interface EvolutionExperimentSummary {
  experiment_id: string
  candidate_id: string
  state: ExperimentState
  revision: number
  known_good_digest: string
  updated_at: number
}

export interface EvolutionAuditEntry {
  sequence: number
  command_id: string
  action: 'create' | 'save'
  revision: number
  state_hash: string
  decision_id: string
  entry_hash: string
  entry: {
    expected_revision: number
    previous_hash: string
    decision: EvolutionDecision
  }
  created_at: number
}

const DDL = `
CREATE TABLE IF NOT EXISTS ctx_evolution_current (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  revision INTEGER NOT NULL CHECK(revision > 0),
  state_json TEXT NOT NULL,
  state_hash TEXT NOT NULL,
  previous_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_evolution_revisions (
  revision INTEGER PRIMARY KEY CHECK(revision > 0),
  command_id TEXT NOT NULL UNIQUE,
  state_json TEXT NOT NULL,
  state_hash TEXT NOT NULL UNIQUE,
  previous_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_evolution_decisions (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  decision_id TEXT NOT NULL UNIQUE,
  experiment_id TEXT,
  revision INTEGER NOT NULL CHECK(revision > 0),
  decision_json TEXT NOT NULL,
  decision_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ctx_evolution_decisions_experiment
  ON ctx_evolution_decisions(experiment_id,sequence);
CREATE TABLE IF NOT EXISTS ctx_evolution_rsi_registrations (
  protocol_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  registration_hash TEXT NOT NULL UNIQUE,
  registration_json TEXT NOT NULL,
  PRIMARY KEY(protocol_id,version)
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_evolution_rsi_certifications (
  certification_hash TEXT PRIMARY KEY,
  registration_hash TEXT NOT NULL UNIQUE,
  certification_json TEXT NOT NULL,
  FOREIGN KEY(registration_hash) REFERENCES ctx_evolution_rsi_registrations(registration_hash)
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_evolution_audit (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL UNIQUE,
  action TEXT NOT NULL CHECK(action IN ('create','save')),
  revision INTEGER NOT NULL CHECK(revision > 0),
  state_hash TEXT NOT NULL,
  decision_id TEXT NOT NULL UNIQUE,
  entry_json TEXT NOT NULL,
  entry_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS ctx_evolution_revisions_no_update BEFORE UPDATE ON ctx_evolution_revisions
BEGIN SELECT RAISE(ABORT,'evolution revisions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ctx_evolution_revisions_no_delete BEFORE DELETE ON ctx_evolution_revisions
BEGIN SELECT RAISE(ABORT,'evolution revisions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ctx_evolution_decisions_no_update BEFORE UPDATE ON ctx_evolution_decisions
BEGIN SELECT RAISE(ABORT,'evolution decisions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ctx_evolution_decisions_no_delete BEFORE DELETE ON ctx_evolution_decisions
BEGIN SELECT RAISE(ABORT,'evolution decisions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ctx_evolution_rsi_registrations_no_update BEFORE UPDATE ON ctx_evolution_rsi_registrations
BEGIN SELECT RAISE(ABORT,'RSI registrations are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ctx_evolution_rsi_registrations_no_delete BEFORE DELETE ON ctx_evolution_rsi_registrations
BEGIN SELECT RAISE(ABORT,'RSI registrations are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ctx_evolution_rsi_certifications_no_update BEFORE UPDATE ON ctx_evolution_rsi_certifications
BEGIN SELECT RAISE(ABORT,'RSI certifications are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ctx_evolution_rsi_certifications_no_delete BEFORE DELETE ON ctx_evolution_rsi_certifications
BEGIN SELECT RAISE(ABORT,'RSI certifications are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ctx_evolution_audit_no_update BEFORE UPDATE ON ctx_evolution_audit
BEGIN SELECT RAISE(ABORT,'evolution audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ctx_evolution_audit_no_delete BEFORE DELETE ON ctx_evolution_audit
BEGIN SELECT RAISE(ABORT,'evolution audit is append-only'); END;
`

const TRANSITIONS: Readonly<Record<ExperimentState, readonly ExperimentState[]>> = {
  draft: ['comparing', 'failed'],
  comparing: ['ready', 'failed'],
  ready: ['canary', 'failed'],
  canary: ['paused', 'promoted', 'rolledBack', 'failed'],
  paused: ['canary', 'rolledBack', 'failed'],
  promoted: ['promoted', 'rolledBack'],
  rolledBack: [],
  failed: [],
}

function now(options: EvolutionVerificationOptions): number {
  return timestamp((options.now ?? Date.now)(), 'now')
}

function jsonClone<T>(value: T): T {
  try {
    const encoded = JSON.stringify(value)
    assertCondition(encoded !== undefined, 'EVOLUTION_SCHEMA_INVALID', 'State must be JSON serializable')
    return JSON.parse(encoded) as T
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) throw error
    fail('EVOLUTION_SCHEMA_INVALID', 'State must be JSON serializable')
  }
}

function encoded(value: unknown): string {
  return JSON.stringify(value)
}

function decode(value: unknown): any {
  assertCondition(typeof value === 'string', 'EVOLUTION_RECORD_CORRUPT', 'A persisted record is not encoded JSON')
  try { return JSON.parse(value) }
  catch { fail('EVOLUTION_RECORD_CORRUPT', 'A persisted record contains malformed JSON') }
}

function array(value: unknown, field: string): any[] {
  assertCondition(Array.isArray(value), 'EVOLUTION_SCHEMA_INVALID', field + ' must be an array')
  return value
}

function nullableText(value: unknown, field: string): string | null {
  if (value === null) return null
  return text(value, field)
}

function canonical(value: unknown): string {
  return sha256Canonical(value)
}

function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b)
}

function validateEvaluation(report: PairedEvaluationReport, experiment: ExperimentSnapshot): void {
  const value = record(report, 'evaluation') as unknown as PairedEvaluationReport
  const { report_hash, ...body } = value
  assertCondition(report_hash === canonical(body), 'EVALUATION_REPORT_HASH_MISMATCH', 'The evaluation report self-hash is invalid')
  assertCondition(value.candidate_artifact_digest === experiment.candidate.manifest.artifact_digest, 'EVALUATION_ARTIFACT_MISMATCH', 'The evaluation report belongs to another candidate')
  assertCondition(value.known_good_digest === experiment.candidate.manifest.known_good_digest, 'EVALUATION_KNOWN_GOOD_MISMATCH', 'The evaluation report belongs to another Known-Good baseline')
}

function validateExperiment(value: ExperimentSnapshot, state: EvolutionPersistentState): void {
  const raw = record(value, 'experiment')
  exactFields(raw, [
    'experiment_id', 'candidate', 'state', 'revision', 'evaluation', 'rollout_manifest_hash',
    'rollout_proof', 'release', 'failure_reason', 'known_good_digest', 'updated_at',
  ], [
    'experiment_id', 'candidate', 'state', 'revision', 'evaluation', 'rollout_manifest_hash',
    'rollout_proof', 'release', 'failure_reason', 'known_good_digest', 'updated_at',
  ], 'experiment')
  text(value.experiment_id, 'experiment_id')
  oneOf(value.state, EXPERIMENT_STATES, 'experiment.state')
  uint(value.revision, 'experiment.revision', 1)
  timestamp(value.updated_at, 'experiment.updated_at')
  hash(value.known_good_digest, 'experiment.known_good_digest')
  assertCondition(value.known_good_digest === state.known_good.current_digest, 'KNOWN_GOOD_CURRENT_MISMATCH', 'Experiment does not reference the current Known-Good')
  const candidate = record(value.candidate, 'candidate')
  exactFields(candidate, ['candidate_id', 'manifest', 'parent_artifact_digest', 'created_at', 'state'], ['candidate_id', 'manifest', 'parent_artifact_digest', 'created_at', 'state'], 'candidate')
  text(value.candidate.candidate_id, 'candidate_id')
  timestamp(value.candidate.created_at, 'candidate.created_at')
  hash(value.candidate.parent_artifact_digest, 'parent_artifact_digest')
  assertCondition(value.candidate.state === value.state, 'EXPERIMENT_CANDIDATE_STATE_MISMATCH', 'Candidate and experiment states must be identical')
  const validation = validateEffectManifest(value.candidate.manifest)
  assertCondition(validation.valid, 'CANDIDATE_MANIFEST_INVALID', 'Candidate EffectManifest is invalid', { issues: validation.issues })
  assertCondition(manifestHash(value.candidate.manifest) === value.candidate.manifest.manifest_hash, 'CANDIDATE_MANIFEST_HASH_MISMATCH', 'Candidate EffectManifest self-hash is invalid')
  assertCondition(state.known_good.history.some(item => item.known_good_digest === value.candidate.manifest.known_good_digest), 'KNOWN_GOOD_BASE_NOT_FOUND', 'Candidate baseline is absent from Known-Good history')
  if (value.evaluation !== null) validateEvaluation(value.evaluation, value)
  if (value.rollout_manifest_hash !== null) hash(value.rollout_manifest_hash, 'rollout_manifest_hash')
  if (value.release !== null) {
    oneOf(value.release.channel, ['LocalRelease', 'DistributionRelease'] as const, 'release.channel')
    uint(value.release.counter, 'release.counter', 1)
    hash(value.release.manifest_digest, 'release.manifest_digest')
  }
  if (value.failure_reason !== null) text(value.failure_reason, 'failure_reason')
}

function validateKnownGood(value: KnownGoodState, publicKey: PublicKeyInput): void {
  const raw = record(value, 'known_good')
  exactFields(raw, ['revision', 'current_digest', 'history'], ['revision', 'current_digest', 'history'], 'known_good')
  uint(value.revision, 'known_good.revision', 1)
  const history = array(value.history, 'known_good.history') as KnownGoodVersion[]
  assertCondition(history.length > 0 && value.revision === history.length, 'KNOWN_GOOD_REVISION_MISMATCH', 'Known-Good revision must equal its append-only history length')
  const ids = new Set<string>()
  for (const [index, pointer] of history.entries()) {
    verifyKnownGoodPointer(pointer, publicKey)
    assertCondition(pointer.generation === index + 1, 'KNOWN_GOOD_CHAIN_REGRESSION', 'Known-Good generations must increase by one')
    assertCondition(pointer.previous_digest === (index === 0 ? '' : history[index - 1].known_good_digest), 'KNOWN_GOOD_CHAIN_BROKEN', 'Known-Good previous_digest does not match its predecessor')
    assertCondition(pointer.reason === (index === 0 ? 'genesis' : pointer.reason), 'KNOWN_GOOD_GENESIS_INVALID', 'Only the first Known-Good can be genesis')
    if (index > 0) oneOf(pointer.reason, ['promotion', 'rollback'] as const, 'known_good.reason')
    assertCondition(!ids.has(pointer.known_good_digest), 'KNOWN_GOOD_REPLAY', 'Known-Good digests cannot repeat')
    ids.add(pointer.known_good_digest)
  }
  assertCondition(value.current_digest === history[history.length - 1].known_good_digest, 'KNOWN_GOOD_CURRENT_MISMATCH', 'Known-Good current_digest must reference the latest history entry')
}

function validateRollouts(state: EvolutionPersistentState, options: EvolutionVerificationOptions): void {
  const ids = new Set<string>()
  for (const rollout of state.rollouts) {
    const raw = record(rollout, 'rollout')
    exactFields(raw, ['experiment_id', 'manifest', 'grant', 'proof'], ['experiment_id', 'manifest', 'grant', 'proof'], 'rollout')
    text(rollout.experiment_id, 'rollout.experiment_id')
    assertCondition(!ids.has(rollout.experiment_id), 'ROLLOUT_REPLAY', 'Only one rollout record is allowed per experiment')
    ids.add(rollout.experiment_id)
    const experiment = state.experiments.find(item => item.experiment_id === rollout.experiment_id)
    assertCondition(experiment, 'ROLLOUT_EXPERIMENT_NOT_FOUND', 'Rollout experiment is absent')
    const { manifest_hash, ...manifestBody } = rollout.manifest
    assertCondition(manifest_hash === canonical(manifestBody), 'ROLLOUT_MANIFEST_HASH_MISMATCH', 'RolloutManifest self-hash is invalid')
    assertCondition(rollout.manifest.candidate_artifact_digest === experiment.candidate.manifest.artifact_digest, 'ROLLOUT_BINDING_MISMATCH', 'Rollout candidate does not match the experiment')
    assertCondition(rollout.manifest.known_good_digest === experiment.candidate.manifest.known_good_digest, 'ROLLOUT_BINDING_MISMATCH', 'Rollout baseline does not match the candidate')
    const signers = options.rolloutSigners ?? {}
    verifyRolloutGrant(rollout.grant, rollout.manifest, rollout.grant.issued_at, 0, signers)
    assertCondition(rollout.grant.rollout_manifest_hash === rollout.manifest.manifest_hash, 'ROLLOUT_GRANT_BINDING_MISMATCH', 'RolloutGrant belongs to another manifest')
    if (rollout.proof !== null) {
      assertCondition(rollout.proof.manifest_hash === rollout.manifest.manifest_hash, 'ROLLOUT_PROOF_BINDING_MISMATCH', 'RolloutProof belongs to another manifest')
      verifyRolloutProof(rollout.proof, {
        candidateArtifactDigest: experiment.candidate.manifest.artifact_digest,
        currentKnownGoodDigest: rollout.proof.promoted_known_good.known_good_digest,
        knownGoodPublicKey: options.knownGoodPublicKey,
      })
      assertCondition(state.known_good.history.some(item => item.known_good_digest === rollout.proof?.promoted_known_good.known_good_digest), 'ROLLOUT_PROOF_KNOWN_GOOD_NOT_FOUND', 'Promoted Known-Good is absent from history')
    }
    if (['canary', 'paused', 'promoted', 'rolledBack'].includes(experiment.state)) {
      assertCondition(experiment.rollout_manifest_hash === rollout.manifest.manifest_hash, 'ROLLOUT_MANIFEST_BINDING_MISMATCH', 'Experiment does not bind the persisted RolloutManifest')
      assertCondition(same(experiment.rollout_proof, rollout.proof), 'ROLLOUT_PROOF_BINDING_MISMATCH', 'Experiment and rollout proof differ')
    }
  }
  for (const experiment of state.experiments) {
    if (['canary', 'paused', 'promoted', 'rolledBack'].includes(experiment.state)) {
      assertCondition(ids.has(experiment.experiment_id), 'ROLLOUT_RECORD_REQUIRED', 'A canary, promoted or rolled-back experiment requires its RolloutManifest and Grant')
    }
    if (experiment.state === 'promoted') assertCondition(experiment.rollout_proof !== null, 'ROLLOUT_PROOF_REQUIRED', 'A promoted experiment requires RolloutProof')
  }
}

function validateReleases(state: EvolutionPersistentState, options: EvolutionVerificationOptions): void {
  const digests = new Set<string>()
  const highWater = new Map<string, number>()
  for (const release of state.releases) {
    const raw = record(release, 'release_record')
    exactFields(raw, ['experiment_id', 'manifest', 'evaluation', 'recorded_at'], ['experiment_id', 'manifest', 'evaluation', 'recorded_at'], 'release_record')
    const experiment = state.experiments.find(item => item.experiment_id === release.experiment_id)
    assertCondition(experiment, 'RELEASE_EXPERIMENT_NOT_FOUND', 'Release experiment is absent')
    timestamp(release.recorded_at, 'release.recorded_at')
    verifyReleaseManifest(release.manifest, {
      signers: options.releaseSigners ?? {},
      now: release.manifest.issued_at,
      releaseCounterHighWater: highWater.get(release.manifest.signer_id) ?? 0,
    })
    highWater.set(release.manifest.signer_id, release.manifest.release_counter)
    assertCondition(release.manifest.candidate_artifact_digest === experiment.candidate.manifest.artifact_digest, 'RELEASE_ARTIFACT_MISMATCH', 'Release candidate does not match the experiment')
    if (release.evaluation !== null) verifyReleaseEvaluationReport(release.evaluation, release.manifest, options.releaseEvaluators ?? {})
    const digest = releaseManifestDigest(release.manifest)
    assertCondition(!digests.has(digest), 'RELEASE_REPLAY', 'A release manifest cannot be recorded twice')
    digests.add(digest)
    assertCondition(release.manifest.signature.length > 0, 'RELEASE_SIGNATURE_INVALID', 'Release signature is required')
    // This assertion also covers builds where verifyReleaseManifest is replaced by an adapter.
    const { signature, ...body } = release.manifest
    const signer = (options.releaseSigners ?? {})[release.manifest.signer_id]
    assertCondition(signer && verifyCanonical(RELEASE_SIGNATURE_DOMAIN, body, signature, signer), 'RELEASE_SIGNATURE_INVALID', 'Release signature is invalid')
  }
  for (const experiment of state.experiments) {
    if (experiment.release === null) continue
    const release = state.releases.find(item => item.experiment_id === experiment.experiment_id && releaseManifestDigest(item.manifest) === experiment.release?.manifest_digest)
    assertCondition(release, 'RELEASE_RECORD_NOT_FOUND', 'Experiment release pointer has no persisted ReleaseManifest')
    assertCondition(release.manifest.channel === experiment.release.channel && release.manifest.release_counter === experiment.release.counter, 'RELEASE_RECORD_MISMATCH', 'Experiment release pointer differs from its release record')
  }
}

function validateRsi(state: EvolutionPersistentState, options: EvolutionVerificationOptions): void {
  const raw = record(state.rsi, 'rsi')
  exactFields(raw, ['registrations', 'certifications'], ['registrations', 'certifications'], 'rsi')
  const registrationIds = new Set<string>()
  const registrationHashes = new Set<string>()
  const at = now(options)
  for (const registration of state.rsi.registrations) {
    verifyRsiPreRegistration(registration, { signers: options.rsiRegistrationSigners ?? {}, now: at })
    const id = registration.protocol_id + ':' + registration.version
    assertCondition(!registrationIds.has(id) && !registrationHashes.has(registration.registration_hash), 'RSI_REGISTRATION_REPLAY', 'RSI protocol versions and registration hashes are append-only and unique')
    registrationIds.add(id)
    registrationHashes.add(registration.registration_hash)
  }
  const certified = new Set<string>()
  for (const certification of state.rsi.certifications) {
    const certifier = (options.rsiCertifiers ?? {})[certification.certifier_id]
    assertCondition(certifier, 'UNTRUSTED_CERTIFIER', 'RSI certifier is not trusted')
    verifyRsiCertification(certification, certifier)
    assertCondition(registrationHashes.has(certification.registration_hash), 'RSI_PREREGISTRATION_NOT_FOUND', 'RSI certification requires its exact pre-registration')
    assertCondition(!certified.has(certification.registration_hash), 'RSI_CERTIFICATION_REPLAY', 'Only one certification is allowed for a pre-registration')
    certified.add(certification.registration_hash)
  }
}

function validateDecision(value: EvolutionDecision): void {
  const raw = record(value, 'decision')
  exactFields(raw, [
    'decision_id', 'experiment_id', 'action', 'from_state', 'to_state', 'expected_revision',
    'resulting_revision', 'actor', 'reason', 'at', 'details',
  ], [
    'decision_id', 'experiment_id', 'action', 'from_state', 'to_state', 'expected_revision',
    'resulting_revision', 'actor', 'reason', 'at', 'details',
  ], 'decision')
  text(value.decision_id, 'decision_id')
  nullableText(value.experiment_id, 'decision.experiment_id')
  text(value.action, 'decision.action')
  text(value.actor, 'decision.actor')
  text(value.reason, 'decision.reason')
  timestamp(value.at, 'decision.at')
  uint(value.expected_revision, 'decision.expected_revision')
  uint(value.resulting_revision, 'decision.resulting_revision', 1)
  assertCondition(value.resulting_revision === value.expected_revision + 1, 'DECISION_REVISION_MISMATCH', 'Decision revisions must be contiguous')
  if (value.from_state !== null) oneOf(value.from_state, EXPERIMENT_STATES, 'decision.from_state')
  if (value.to_state !== null) oneOf(value.to_state, EXPERIMENT_STATES, 'decision.to_state')
}

function validateState(value: EvolutionPersistentState, options: EvolutionVerificationOptions): EvolutionPersistentState {
  const state = jsonClone(value)
  const raw = record(state, 'state')
  exactFields(raw, ['schema_version', 'store_id', 'revision', 'experiments', 'known_good', 'rollouts', 'releases', 'decisions', 'rsi'], ['schema_version', 'store_id', 'revision', 'experiments', 'known_good', 'rollouts', 'releases', 'decisions', 'rsi'], 'state')
  assertCondition(state.schema_version === EVOLUTION_STORE_SCHEMA, 'EVOLUTION_SCHEMA_INVALID', 'Expected evolution-store/v1')
  text(state.store_id, 'store_id')
  uint(state.revision, 'state.revision', 1)
  array(state.experiments, 'experiments')
  array(state.rollouts, 'rollouts')
  array(state.releases, 'releases')
  array(state.decisions, 'decisions')
  validateKnownGood(state.known_good, options.knownGoodPublicKey)
  const experimentIds = new Set<string>()
  const candidateIds = new Set<string>()
  for (const experiment of state.experiments) {
    validateExperiment(experiment, state)
    assertCondition(!experimentIds.has(experiment.experiment_id), 'EXPERIMENT_REPLAY', 'Experiment ids must be unique')
    assertCondition(!candidateIds.has(experiment.candidate.candidate_id), 'CANDIDATE_REPLAY', 'Candidate ids must be unique')
    experimentIds.add(experiment.experiment_id)
    candidateIds.add(experiment.candidate.candidate_id)
  }
  const decisionIds = new Set<string>()
  for (const [index, decision] of state.decisions.entries()) {
    validateDecision(decision)
    assertCondition(!decisionIds.has(decision.decision_id), 'DECISION_REPLAY', 'Decision ids must be unique')
    decisionIds.add(decision.decision_id)
    assertCondition(decision.resulting_revision === index + 1, 'DECISION_HISTORY_GAP', 'Decision history must have one entry for every snapshot revision')
    if (decision.experiment_id !== null) assertCondition(experimentIds.has(decision.experiment_id), 'DECISION_EXPERIMENT_NOT_FOUND', 'Decision experiment is absent')
  }
  assertCondition(state.decisions.length === state.revision, 'DECISION_HISTORY_REQUIRED', 'Every snapshot revision needs exactly one decision')
  validateRollouts(state, options)
  validateReleases(state, options)
  validateRsi(state, options)
  return snapshot(state)
}

function validatePrefix(previous: unknown[], next: unknown[], code: string, message: string): void {
  assertCondition(next.length >= previous.length, code, message)
  for (let index = 0; index < previous.length; index += 1) assertCondition(same(previous[index], next[index]), code, message)
}

function candidateBody(experiment: ExperimentSnapshot): unknown {
  const { state: _state, ...body } = experiment.candidate
  return body
}

function validateTransition(previous: EvolutionPersistentState, input: EvolutionPersistentState, decision: EvolutionDecision): void {
  assertCondition(input.store_id === previous.store_id, 'EVOLUTION_STORE_MISMATCH', 'Cannot replace the store identity')
  assertCondition(input.revision === previous.revision, 'REVISION_CONFLICT', 'Input state must be based on expectedRevision')
  assertCondition(input.experiments.length >= previous.experiments.length, 'EXPERIMENT_SET_IMMUTABLE', 'Experiments may only be appended; existing experiments cannot be removed')
  validatePrefix(previous.known_good.history, input.known_good.history, 'KNOWN_GOOD_HISTORY_REWRITE', 'Known-Good history is append-only')
  assertCondition(input.known_good.history.length <= previous.known_good.history.length + 1, 'KNOWN_GOOD_REVISION_CONFLICT', 'At most one Known-Good transition can be committed per snapshot')
  validatePrefix(previous.releases, input.releases, 'RELEASE_HISTORY_REWRITE', 'Release records are append-only')
  validatePrefix(previous.decisions, input.decisions, 'DECISION_HISTORY_REWRITE', 'Client saves cannot rewrite decisions')
  assertCondition(input.decisions.length === previous.decisions.length, 'DECISION_APPEND_REQUIRED', 'Decisions are appended by the store, not supplied inside input state')
  validatePrefix(previous.rsi.registrations, input.rsi.registrations, 'RSI_HISTORY_REWRITE', 'RSI pre-registrations are append-only')
  validatePrefix(previous.rsi.certifications, input.rsi.certifications, 'RSI_HISTORY_REWRITE', 'RSI certifications are append-only')
  assertCondition(input.rollouts.length >= previous.rollouts.length, 'ROLLOUT_HISTORY_REWRITE', 'Rollout records cannot be removed')
  const changed: Array<{ before: ExperimentSnapshot, after: ExperimentSnapshot }> = []
  for (let index = 0; index < previous.experiments.length; index += 1) {
    const before = previous.experiments[index]
    const after = input.experiments[index]
    assertCondition(before.experiment_id === after.experiment_id, 'EXPERIMENT_SET_IMMUTABLE', 'Experiment order and identity are immutable')
    if (same(before, after)) continue
    changed.push({ before, after })
    assertCondition(after.revision === before.revision + 1, 'REVISION_CONFLICT', 'Changed experiment revision must advance by one', { expectedRevision: before.revision, actualRevision: after.revision })
    assertCondition(TRANSITIONS[before.state].includes(after.state), 'INVALID_STATE_TRANSITION', 'Cannot transition from ' + before.state + ' to ' + after.state)
    assertCondition(same(candidateBody(before), candidateBody(after)), 'CANDIDATE_IMMUTABLE', 'Candidate identity and manifest are immutable')
    if (before.evaluation !== null) assertCondition(same(before.evaluation, after.evaluation), 'EVALUATION_IMMUTABLE', 'An accepted evaluation report cannot be replaced')
    if (before.rollout_manifest_hash !== null) assertCondition(before.rollout_manifest_hash === after.rollout_manifest_hash, 'ROLLOUT_MANIFEST_IMMUTABLE', 'Rollout manifest binding cannot be replaced')
    if (before.rollout_proof !== null) assertCondition(same(before.rollout_proof, after.rollout_proof), 'ROLLOUT_PROOF_IMMUTABLE', 'RolloutProof is immutable')
    assertCondition(after.updated_at >= before.updated_at, 'EXPERIMENT_TIME_REGRESSION', 'Experiment updated_at cannot regress')
    if (before.state !== 'promoted' || after.state !== 'promoted') assertCondition(same(before.release, after.release), 'RELEASE_STATE_INVALID', 'Only a promoted experiment can record a release')
  }
  const appendedExperiments = input.experiments.slice(previous.experiments.length)
  for (const added of appendedExperiments) {
    assertCondition(added.state === 'draft' && added.candidate.state === 'draft' && added.revision === 1, 'INITIAL_EXPERIMENT_INVALID', 'An appended experiment must be a draft at revision 1')
    assertCondition(added.evaluation === null && added.rollout_manifest_hash === null && added.rollout_proof === null && added.release === null, 'INITIAL_EXPERIMENT_INVALID', 'An appended experiment cannot include later-stage evidence')
    assertCondition(added.known_good_digest === input.known_good.current_digest, 'KNOWN_GOOD_BASE_MISMATCH', 'An appended experiment must bind the current Known-Good')
  }
  assertCondition(changed.length <= 1, 'EVOLUTION_BATCH_AMBIGUOUS', 'One decision can audit at most one experiment transition')
  assertCondition(appendedExperiments.length === 0 || changed.length === 0, 'EVOLUTION_BATCH_AMBIGUOUS', 'A new experiment cannot be appended in the same decision as another experiment transition')
  const transition = changed[0]
  const expectedExperimentId = transition?.after.experiment_id ?? null
  assertCondition(decision.experiment_id === expectedExperimentId, 'DECISION_EXPERIMENT_MISMATCH', 'Decision must identify the changed experiment, or null for a global evidence append')
  assertCondition(decision.from_state === (transition?.before.state ?? null) && decision.to_state === (transition?.after.state ?? null), 'DECISION_STATE_MISMATCH', 'Decision states must match the experiment transition')
  if (transition?.after.state === 'comparing') assertCondition(transition.after.evaluation === null, 'EVALUATION_STATE_INVALID', 'Comparison cannot start with an accepted report')
  if (transition?.after.state === 'ready') assertCondition(transition.after.evaluation !== null, 'EVALUATION_REPORT_REQUIRED', 'Ready requires an evaluation report')
  if (transition?.after.state === 'canary' && transition.before.state !== 'paused') assertCondition(transition.after.rollout_manifest_hash !== null, 'ROLLOUT_MANIFEST_REQUIRED', 'Canary requires a RolloutManifest hash')
  if (transition?.after.state === 'promoted' && transition.before.state !== 'promoted') {
    const appended = input.known_good.history[input.known_good.history.length - 1]
    assertCondition(input.known_good.history.length === previous.known_good.history.length + 1 && appended.reason === 'promotion', 'KNOWN_GOOD_PROMOTION_REQUIRED', 'Promotion must append a signed promotion pointer')
    const proof = transition.after.rollout_proof as RolloutProof | null
    assertCondition(proof !== null && proof.promoted_known_good.known_good_digest === appended.known_good_digest, 'KNOWN_GOOD_PROMOTION_MISMATCH', 'RolloutProof must bind the new Known-Good')
  }
  if (transition?.before.state === 'promoted' && transition.after.state === 'rolledBack') {
    const appended = input.known_good.history[input.known_good.history.length - 1]
    assertCondition(input.known_good.history.length === previous.known_good.history.length + 1 && appended.reason === 'rollback', 'KNOWN_GOOD_ROLLBACK_REQUIRED', 'Rollback after promotion must append a signed rollback pointer')
  }
  for (let index = 0; index < previous.rollouts.length; index += 1) {
    const before = previous.rollouts[index]
    const after = input.rollouts[index]
    assertCondition(before.experiment_id === after.experiment_id && same(before.manifest, after.manifest) && same(before.grant, after.grant), 'ROLLOUT_EVIDENCE_IMMUTABLE', 'RolloutManifest and Grant are immutable after canary starts')
    if (before.proof !== null) assertCondition(same(before.proof, after.proof), 'ROLLOUT_PROOF_IMMUTABLE', 'RolloutProof cannot be replaced')
  }
}

function rowStateHash(row: any): string {
  const state = decode(row.state_json)
  assertCondition(state && state.schema_version === EVOLUTION_STORE_SCHEMA && state.revision === Number(row.revision), 'EVOLUTION_REVISION_SCHEMA_INVALID', 'Revision schema or number does not match its row')
  const digest = canonical(state)
  assertCondition(digest === row.state_hash, 'EVOLUTION_REVISION_HASH_MISMATCH', 'Persisted revision hash does not match its state')
  return digest
}

function loadFromDatabase(database: SqliteDatabase, options: EvolutionVerificationOptions): EvolutionPersistentState | null {
  const current = database.get('SELECT * FROM ctx_evolution_current WHERE singleton=1')
  if (!current) return null
  const state = decode(current.state_json) as EvolutionPersistentState
  const digest = canonical(state)
  assertCondition(digest === current.state_hash, 'EVOLUTION_STATE_HASH_MISMATCH', 'Current evolution state hash mismatch')
  const rows = database.all('SELECT * FROM ctx_evolution_revisions ORDER BY revision')
  assertCondition(rows.length === Number(current.revision), 'EVOLUTION_REVISION_GAP', 'A snapshot revision is missing')
  let previousHash = ''
  const hashes = new Map<number, string>()
  for (const [index, row] of rows.entries()) {
    assertCondition(Number(row.revision) === index + 1 && row.previous_hash === previousHash, 'EVOLUTION_REVISION_CHAIN_BROKEN', 'Snapshot revision chain is broken')
    const rowHash = rowStateHash(row)
    hashes.set(Number(row.revision), rowHash)
    previousHash = rowHash
  }
  const head = database.get('SELECT * FROM ctx_evolution_revisions WHERE revision=?', Number(current.revision))
  assertCondition(head && head.state_hash === current.state_hash && head.previous_hash === current.previous_hash, 'EVOLUTION_CURRENT_REVISION_MISMATCH', 'Current state does not match its immutable revision')
  assertCondition(previousHash === digest, 'EVOLUTION_CURRENT_REVISION_MISMATCH', 'Current state is not the revision-chain head')
  const decisionRows = database.all('SELECT * FROM ctx_evolution_decisions ORDER BY sequence')
  assertCondition(decisionRows.length === state.decisions?.length, 'DECISION_HISTORY_MISMATCH', 'Decision table and snapshot differ')
  for (const [index, row] of decisionRows.entries()) {
    const decision = decode(row.decision_json) as EvolutionDecision
    assertCondition(canonical(decision) === row.decision_hash && same(decision, state.decisions[index]), 'DECISION_HASH_MISMATCH', 'Decision audit record is corrupt')
    assertCondition(row.decision_id === decision.decision_id && Number(row.revision) === decision.resulting_revision, 'DECISION_HISTORY_MISMATCH', 'Decision audit index is corrupt')
  }
  const registrationRows = database.all('SELECT * FROM ctx_evolution_rsi_registrations ORDER BY rowid')
  assertCondition(registrationRows.length === state.rsi?.registrations?.length, 'RSI_HISTORY_MISMATCH', 'RSI registration table and snapshot differ')
  for (const [index, row] of registrationRows.entries()) {
    const registration = decode(row.registration_json)
    assertCondition(row.registration_hash === registration.registration_hash && same(registration, state.rsi.registrations[index]), 'RSI_REGISTRATION_HASH_MISMATCH', 'Persisted RSI registration is corrupt')
  }
  const certificationRows = database.all('SELECT * FROM ctx_evolution_rsi_certifications ORDER BY rowid')
  assertCondition(certificationRows.length === state.rsi?.certifications?.length, 'RSI_HISTORY_MISMATCH', 'RSI certification table and snapshot differ')
  for (const [index, row] of certificationRows.entries()) {
    const certification = decode(row.certification_json)
    assertCondition(row.certification_hash === certification.certification_hash && same(certification, state.rsi.certifications[index]), 'RSI_CERTIFICATION_HASH_MISMATCH', 'Persisted RSI certification is corrupt')
  }
  const auditRows = database.all('SELECT * FROM ctx_evolution_audit ORDER BY sequence')
  assertCondition(auditRows.length === rows.length, 'EVOLUTION_AUDIT_GAP', 'Every snapshot revision requires one audit entry')
  for (const row of auditRows) {
    const entry = decode(row.entry_json)
    assertCondition(canonical(entry) === row.entry_hash, 'EVOLUTION_AUDIT_HASH_MISMATCH', 'Audit entry hash mismatch')
    assertCondition(hashes.get(Number(row.revision)) === row.state_hash && entry.decision?.resulting_revision === Number(row.revision), 'EVOLUTION_AUDIT_MISMATCH', 'Audit entry does not bind its snapshot revision')
  }
  return validateState(state, options)
}

function makeDecision(input: EvolutionDecisionInput, commandId: string, previous: EvolutionPersistentState | null, nextRevision: number, at: number): EvolutionDecision {
  const beforeExperiments = previous?.experiments ?? []
  return {
    decision_id: input.decision_id ?? commandId + ':decision',
    experiment_id: input.experiment_id === undefined ? (beforeExperiments.length === 0 && input.action === 'create' ? null : input.experiment_id ?? null) : input.experiment_id,
    action: text(input.action, 'decision.action'),
    from_state: null,
    to_state: null,
    expected_revision: previous?.revision ?? 0,
    resulting_revision: nextRevision,
    actor: text(input.actor, 'decision.actor'),
    reason: text(input.reason, 'decision.reason'),
    at: timestamp(input.at ?? at, 'decision.at'),
    details: input.details === undefined ? null : jsonClone(input.details),
  }
}

interface CommandPayload {
  operation: 'create' | 'save'
  expectedRevision: number
  input: EvolutionCreateInput | EvolutionPersistentState
  decision: EvolutionDecisionInput
}

function commit(database: SqliteDatabase, payload: CommandPayload, command: { commandId: string }, options: EvolutionVerificationOptions): EvolutionPersistentState {
  assertCondition(payload && (payload.operation === 'create' || payload.operation === 'save'), 'EVOLUTION_OPERATION_INVALID', 'Expected create or save')
  uint(payload.expectedRevision, 'expectedRevision')
  const previous = loadFromDatabase(database, options)
  if (payload.operation === 'create') assertCondition(previous === null && payload.expectedRevision === 0, 'EVOLUTION_STORE_EXISTS', 'Evolution store already exists')
  else {
    assertCondition(previous, 'EVOLUTION_STORE_NOT_FOUND', 'Create the evolution store before saving')
    assertCondition(payload.expectedRevision === previous.revision, 'REVISION_CONFLICT', 'Evolution snapshot changed concurrently', { expectedRevision: payload.expectedRevision, actualRevision: previous.revision })
  }
  const nextRevision = (previous?.revision ?? 0) + 1
  const at = now(options)
  const base = jsonClone(payload.input) as any
  const decision = makeDecision(payload.decision, command.commandId, previous, nextRevision, at)
  let next: EvolutionPersistentState
  if (previous === null) {
    assertCondition(payload.operation === 'create', 'EVOLUTION_STORE_NOT_FOUND', 'Evolution store is absent')
    const input = base as EvolutionCreateInput
    next = {
      schema_version: EVOLUTION_STORE_SCHEMA,
      store_id: input.store_id ?? command.commandId,
      revision: 1,
      experiments: input.experiments,
      known_good: input.known_good,
      rollouts: [],
      releases: [],
      rsi: input.rsi ?? { registrations: [], certifications: [] },
      decisions: [],
    }
    decision.experiment_id = next.experiments.length === 1 ? next.experiments[0].experiment_id : null
    decision.from_state = null
    decision.to_state = next.experiments.length === 1 ? next.experiments[0].state : null
    for (const experiment of next.experiments) {
      assertCondition(experiment.state === 'draft' && experiment.revision === 1, 'INITIAL_EXPERIMENT_INVALID', 'New experiments must be draft revision 1')
      assertCondition(experiment.evaluation === null && experiment.rollout_manifest_hash === null && experiment.rollout_proof === null && experiment.release === null, 'INITIAL_EXPERIMENT_INVALID', 'New experiments cannot include later-stage evidence')
    }
  } else {
    assertCondition(payload.operation === 'save', 'EVOLUTION_STORE_EXISTS', 'Evolution store already exists')
    next = base as EvolutionPersistentState
    const changed = next.experiments.find((experiment, index) => index < previous.experiments.length && !same(experiment, previous.experiments[index]))
    decision.experiment_id = changed?.experiment_id ?? null
    decision.from_state = changed ? previous.experiments.find(item => item.experiment_id === changed.experiment_id)?.state ?? null : null
    decision.to_state = changed?.state ?? null
    validateTransition(previous, next, decision)
  }
  next.revision = nextRevision
  next.decisions = [...next.decisions, decision]
  const validated = validateState(next, options)
  const stateHash = canonical(validated)
  const previousHash = previous ? canonical(previous) : ''
  const stateJson = encoded(validated)
  const decisionJson = encoded(decision)
  const decisionHash = canonical(decision)
  const auditBody = { expected_revision: payload.expectedRevision, previous_hash: previousHash, decision }
  const auditJson = encoded(auditBody)
  const auditHash = canonical(auditBody)
  if (previous === null) {
    database.run('INSERT INTO ctx_evolution_current(singleton,revision,state_json,state_hash,previous_hash,updated_at) VALUES (1,?,?,?,?,?)', nextRevision, stateJson, stateHash, previousHash, at)
  } else {
    const result = database.run('UPDATE ctx_evolution_current SET revision=?,state_json=?,state_hash=?,previous_hash=?,updated_at=? WHERE singleton=1 AND revision=? AND state_hash=?', nextRevision, stateJson, stateHash, previousHash, at, previous.revision, canonical(previous))
    assertCondition(Number(result.changes) === 1, 'REVISION_CONFLICT', 'Evolution snapshot changed concurrently')
  }
  database.run('INSERT INTO ctx_evolution_revisions(revision,command_id,state_json,state_hash,previous_hash,created_at) VALUES (?,?,?,?,?,?)', nextRevision, command.commandId, stateJson, stateHash, previousHash, at)
  database.run('INSERT INTO ctx_evolution_decisions(decision_id,experiment_id,revision,decision_json,decision_hash,created_at) VALUES (?,?,?,?,?,?)', decision.decision_id, decision.experiment_id, nextRevision, decisionJson, decisionHash, at)
  const oldRegistrations = previous?.rsi.registrations.length ?? 0
  for (const registration of validated.rsi.registrations.slice(oldRegistrations)) {
    database.run('INSERT INTO ctx_evolution_rsi_registrations(protocol_id,version,registration_hash,registration_json) VALUES (?,?,?,?)', registration.protocol_id, registration.version, registration.registration_hash, encoded(registration))
  }
  const oldCertifications = previous?.rsi.certifications.length ?? 0
  for (const certification of validated.rsi.certifications.slice(oldCertifications)) {
    database.run('INSERT INTO ctx_evolution_rsi_certifications(certification_hash,registration_hash,certification_json) VALUES (?,?,?)', certification.certification_hash, certification.registration_hash, encoded(certification))
  }
  database.run('INSERT INTO ctx_evolution_audit(command_id,action,revision,state_hash,decision_id,entry_json,entry_hash,created_at) VALUES (?,?,?,?,?,?,?,?)', command.commandId, payload.operation, nextRevision, stateHash, decision.decision_id, auditJson, auditHash, at)
  return validated
}

/**
 * Closed LocalWriter registry entries. Merge these entries into the same writer
 * and database used by the plugin; the handler commits snapshot, audit and RSI
 * rows before LocalWriter writes its command receipt and outbox in that transaction.
 */
export function createEvolutionWriterCommands(options: PersistentEvolutionStoreOptions & { database: SqliteDatabase }): Record<string, (input: any) => EvolutionPersistentState> {
  return {
    [EVOLUTION_WRITER_COMMAND]: ({ payload, command }: { payload: CommandPayload, command: { commandId: string } }) => {
      try { return commit(options.database, payload, command, options) }
      catch (error) {
        // openSqlite preserves ContextError/LocalWriterError public codes, while
        // domain EvolutionError would otherwise be flattened to STORE_FAILURE.
        if (error instanceof EvolutionError) throw new LocalWriterError(error.code, error.message)
        throw error
      }
    },
  }
}

export class PersistentEvolutionStore {
  readonly database: SqliteDatabase
  readonly writer: EvolutionLocalWriter
  readonly #options: EvolutionVerificationOptions
  readonly #ownsWriter: boolean

  constructor(options: PersistentEvolutionStoreOptions) {
    assertCondition(options && typeof options === 'object', 'INVALID_INPUT', 'PersistentEvolutionStore options are required')
    assertCondition(options.knownGoodPublicKey, 'UNTRUSTED_SIGNER', 'A trusted Known-Good public key is required')
    this.#options = options
    this.#ownsWriter = !options.writer
    if (options.writer) {
      this.writer = options.writer
      this.database = options.writer.database
    } else {
      assertCondition(options.database, 'INVALID_INPUT', 'A transactional SQLite adapter is required')
      this.database = options.database!
      this.writer = createLocalWriter({
        database: this.database,
        role: 'evolution',
        writerId: options.writerId,
        incarnationId: options.incarnationId,
        leaseMs: options.leaseMs,
        now: options.now,
        commands: createEvolutionWriterCommands({ ...options, database: this.database }),
      }) as EvolutionLocalWriter
    }
    this.database.transaction(() => { this.database.exec(DDL) })
  }

  create(input: EvolutionCreateInput, options: EvolutionCreateOptions = {}): EvolutionPersistentState {
    const decision: EvolutionDecisionInput = {
      action: options.decision?.action ?? 'create',
      actor: options.decision?.actor ?? 'local-writer',
      reason: options.decision?.reason ?? 'create evolution snapshot',
      decision_id: options.decision?.decision_id,
      experiment_id: options.decision?.experiment_id,
      at: options.decision?.at,
      details: options.decision?.details,
    }
    const payload: CommandPayload = { operation: 'create', expectedRevision: 0, input, decision }
    const result = this.writer.dispatchSync({ commandId: options.commandId, type: EVOLUTION_WRITER_COMMAND, scopeId: input.store_id, effect: { write: true, evolution: true }, payload }) as EvolutionPersistentState
    return snapshot(result)
  }

  save(state: EvolutionPersistentState, options: EvolutionSaveOptions): EvolutionPersistentState {
    uint(options.expectedRevision, 'expectedRevision')
    assertCondition(state.revision === options.expectedRevision, 'REVISION_CONFLICT', 'Input state revision must equal expectedRevision')
    const payload: CommandPayload = { operation: 'save', expectedRevision: options.expectedRevision, input: state, decision: options.decision }
    const result = this.writer.dispatchSync({ commandId: options.commandId, type: EVOLUTION_WRITER_COMMAND, scopeId: state.store_id, effect: { write: true, evolution: true }, payload }) as EvolutionPersistentState
    return snapshot(result)
  }

  load(): EvolutionPersistentState | null {
    const value = loadFromDatabase(this.database, this.#options)
    return value === null ? null : snapshot(value)
  }

  get(experimentId: string): ExperimentSnapshot | null {
    text(experimentId, 'experiment_id')
    const state = this.load()
    return snapshot(state?.experiments.find(item => item.experiment_id === experimentId) ?? null)
  }

  list(): EvolutionExperimentSummary[] {
    const state = this.load()
    return snapshot((state?.experiments ?? []).map(item => ({
      experiment_id: item.experiment_id,
      candidate_id: item.candidate.candidate_id,
      state: item.state,
      revision: item.revision,
      known_good_digest: item.known_good_digest,
      updated_at: item.updated_at,
    })))
  }

  decisionHistory(experimentId?: string): EvolutionDecision[] {
    if (experimentId !== undefined) text(experimentId, 'experiment_id')
    const state = this.load()
    return snapshot((state?.decisions ?? []).filter(item => experimentId === undefined || item.experiment_id === experimentId))
  }

  audit(limit = 100): EvolutionAuditEntry[] {
    uint(limit, 'limit', 1)
    assertCondition(limit <= 1000, 'INVALID_INPUT', 'Audit limit cannot exceed 1000')
    return this.database.all('SELECT * FROM ctx_evolution_audit ORDER BY sequence DESC LIMIT ?', limit).map(row => ({
      sequence: Number(row.sequence),
      command_id: row.command_id,
      action: row.action,
      revision: Number(row.revision),
      state_hash: row.state_hash,
      decision_id: row.decision_id,
      entry_hash: row.entry_hash,
      entry: decode(row.entry_json),
      created_at: Number(row.created_at),
    })).reverse()
  }

  async close(): Promise<void> {
    if (this.#ownsWriter) await this.writer.close?.()
  }
}

export function createPersistentEvolutionStore(options: PersistentEvolutionStoreOptions): PersistentEvolutionStore {
  return new PersistentEvolutionStore(options)
}
