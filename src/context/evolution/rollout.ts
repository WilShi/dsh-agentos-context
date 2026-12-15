import { computeWriteClass, type CapabilityDeltaGrant, type EffectManifest, type VerificationContext, type WriteClass } from '../../evidence/effect.ts'
import {
  assertCondition,
  assertNotExpired,
  clone,
  finiteNumber,
  hash,
  sha256Canonical,
  signCanonical,
  snapshot,
  text,
  timestamp,
  uint,
  verifyCanonical,
  type PublicKeyInput,
  type PrivateKeyInput,
  type ResourceScope,
} from './common.ts'
import { EffectGate, GrantNonceLedger, type EffectGateDecision, type GrantConsumption } from './effects.ts'
import type { EvolutionExperiment } from './experiment.ts'
import { knownGoodInputFromCandidate, verifyKnownGoodPointer, type KnownGoodRegistry, type KnownGoodVersion } from './known-good.ts'

export const ROLLOUT_GRANT_SIGNATURE_DOMAIN = 'agentos-evolution/rollout-grant/v1'

export interface RolloutManifest {
  schema_version: 'rollout/v1'
  candidate_artifact_digest: string
  known_good_digest: string
  write_class: WriteClass
  scope: {
    traffic_percent: number
    device_ids: string[]
    isolated_write_path: string
  }
  resource_ceiling: ResourceScope
  capability_delta_hash: string
  route_policy_id: string
  route_grant_id: string
  deadline: number
  min_observation_ms: number
  min_samples: number
  required_evidence: string[]
  slo: {
    min_quality: number
    max_p95_latency_ms: number
    error_budget_limit: number
  }
  rollback_known_good_digest: string
  manifest_hash: string
}

export interface RolloutManifestInput {
  candidate: EffectManifest
  baseline: KnownGoodVersion
  verification: VerificationContext
  scope: RolloutManifest['scope']
  resource_ceiling: ResourceScope
  capability_grant?: CapabilityDeltaGrant
  route_policy_id?: string
  route_grant_id?: string
  deadline: number
  min_observation_ms: number
  min_samples: number
  required_evidence: string[]
  slo: RolloutManifest['slo']
  now: number
}

export function createRolloutManifest(input: RolloutManifestInput): RolloutManifest {
  assertCondition(input.candidate.known_good_digest === input.baseline.known_good_digest, 'KNOWN_GOOD_BASE_MISMATCH', 'Rollout must bind the current Known-Good')
  assertCondition(input.baseline.known_good_digest.length > 0, 'ROLLBACK_POINT_REQUIRED', 'A rollback point is required')
  const writeClass = computeWriteClass(input.candidate, input.verification)
  assertCondition(writeClass !== 'FORBIDDEN_AUTO', 'FORBIDDEN_AUTO_ROLLOUT', 'FORBIDDEN_AUTO cannot enter automatic rollout')
  assertCondition(input.scope.traffic_percent > 0 && input.scope.traffic_percent <= 100, 'ROLLOUT_SCOPE_INVALID', 'Traffic percentage must be in (0, 100]')
  for (const device of input.scope.device_ids) text(device, 'device_id')
  assertCondition(new Set(input.scope.device_ids).size === input.scope.device_ids.length, 'ROLLOUT_SCOPE_INVALID', 'Rollout device ids must be unique')
  if (writeClass === 'READ_ONLY') {
    assertCondition(input.scope.isolated_write_path === '', 'READ_ONLY_WRITE_SCOPE', 'READ_ONLY rollout cannot declare a write domain')
  } else if (writeClass === 'SINGLE_DEVICE_WRITE') {
    assertCondition(input.scope.device_ids.length === 1, 'SINGLE_DEVICE_SCOPE_REQUIRED', 'SINGLE_DEVICE_WRITE requires exactly one device')
    assertCondition(input.scope.isolated_write_path.length > 0, 'ISOLATED_WRITE_PATH_REQUIRED', 'SINGLE_DEVICE_WRITE requires an isolated write path')
  } else {
    assertCondition(input.scope.device_ids.length >= 1, 'STATEFUL_DEVICE_SCOPE_REQUIRED', 'STATEFUL_WRITE requires an explicit controlled device scope')
    assertCondition(input.scope.isolated_write_path.length > 0, 'ISOLATED_WRITE_PATH_REQUIRED', 'STATEFUL_WRITE requires a frozen-replica path')
  }
  assertCondition(input.deadline > input.now, 'ROLLOUT_DEADLINE_INVALID', 'Rollout deadline must be in the future')
  uint(input.min_observation_ms, 'min_observation_ms')
  uint(input.min_samples, 'min_samples', 1)
  assertCondition(input.required_evidence.length > 0 && new Set(input.required_evidence).size === input.required_evidence.length, 'ROLLOUT_EVIDENCE_INVALID', 'Required evidence ids must be non-empty and unique')
  finiteNumber(input.slo.min_quality, 'slo.min_quality')
  finiteNumber(input.slo.max_p95_latency_ms, 'slo.max_p95_latency_ms')
  finiteNumber(input.slo.error_budget_limit, 'slo.error_budget_limit')
  const body = {
    schema_version: 'rollout/v1' as const,
    candidate_artifact_digest: input.candidate.artifact_digest,
    known_good_digest: input.baseline.known_good_digest,
    write_class: writeClass,
    scope: clone(input.scope),
    resource_ceiling: clone(input.resource_ceiling),
    capability_delta_hash: input.capability_grant?.delta_hash ?? '',
    route_policy_id: input.route_policy_id ?? '',
    route_grant_id: input.route_grant_id ?? '',
    deadline: input.deadline,
    min_observation_ms: input.min_observation_ms,
    min_samples: input.min_samples,
    required_evidence: [...input.required_evidence].sort(),
    slo: clone(input.slo),
    rollback_known_good_digest: input.baseline.known_good_digest,
  }
  return snapshot({ ...body, manifest_hash: sha256Canonical(body) })
}

export function verifyRolloutManifest(manifest: RolloutManifest, candidate: EffectManifest, baseline: KnownGoodVersion, verification: VerificationContext): void {
  const { manifest_hash, ...body } = manifest
  assertCondition(manifest_hash === sha256Canonical(body), 'ROLLOUT_MANIFEST_HASH_MISMATCH', 'RolloutManifest self-hash mismatch')
  assertCondition(manifest.candidate_artifact_digest === candidate.artifact_digest && manifest.known_good_digest === baseline.known_good_digest, 'ROLLOUT_BINDING_MISMATCH', 'Rollout candidate or Known-Good binding mismatch')
  assertCondition(manifest.write_class === computeWriteClass(candidate, verification), 'WRITE_CLASS_MISMATCH', 'Rollout WriteClass must be computed by effect/v1')
  assertCondition(manifest.rollback_known_good_digest === baseline.known_good_digest, 'ROLLBACK_POINT_MISMATCH', 'Rollout rollback point is not the current unrevoked Known-Good')
}

export interface RolloutGrant {
  schema_version: 'rollout-grant/v1'
  grant_id: string
  rollout_manifest_hash: string
  issued_at: number
  not_after: number
  nonce: string
  revocation_sequence: number
  signer_id: string
  signature: string
}

export function signRolloutGrant(input: Omit<RolloutGrant, 'schema_version' | 'signature'>, privateKey: PrivateKeyInput): RolloutGrant {
  const body = { schema_version: 'rollout-grant/v1' as const, ...clone(input) }
  return snapshot({ ...body, signature: signCanonical(ROLLOUT_GRANT_SIGNATURE_DOMAIN, body, privateKey) })
}

export function verifyRolloutGrant(grant: RolloutGrant, manifest: RolloutManifest, now: number, currentRevocationSequence: number, signers: Readonly<Record<string, PublicKeyInput>>): void {
  assertCondition(grant.schema_version === 'rollout-grant/v1', 'GRANT_SCHEMA_INVALID', 'Expected rollout-grant/v1')
  assertCondition(grant.rollout_manifest_hash === manifest.manifest_hash, 'ROLLOUT_GRANT_BINDING_MISMATCH', 'RolloutGrant belongs to another manifest')
  assertNotExpired(grant.not_after, now)
  assertCondition(grant.issued_at <= now && grant.issued_at < grant.not_after, 'GRANT_TIME_INVALID', 'RolloutGrant timestamps are invalid')
  assertCondition(grant.revocation_sequence >= currentRevocationSequence, 'GRANT_REVOKED', 'RolloutGrant predates the revocation high-water mark')
  const publicKey = signers[grant.signer_id]
  assertCondition(publicKey, 'UNTRUSTED_SIGNER', 'RolloutGrant signer is not trusted')
  const { signature, ...body } = grant
  assertCondition(verifyCanonical(ROLLOUT_GRANT_SIGNATURE_DOMAIN, body, signature, publicKey), 'ROLLOUT_GRANT_SIGNATURE_INVALID', 'RolloutGrant signature is invalid')
}

export interface StatefulSwitchEvidence {
  frozen_replica_digest: string
  replayed_increment_digest: string
  switch_receipt_digest: string
  compensation_log_hash: string
}

export interface StatefulRolloutAdapter {
  freezeReplica(manifest: RolloutManifest): { frozen_replica_digest: string }
  replayIncrements(manifest: RolloutManifest, frozen_replica_digest: string): { replayed_increment_digest: string }
  atomicSwitch(manifest: RolloutManifest, frozen_replica_digest: string, replayed_increment_digest: string): { switch_receipt_digest: string, compensation_log_hash: string }
  rollback?(manifest: RolloutManifest, evidence: StatefulSwitchEvidence): void
}

export interface RolloutObservation {
  sample_count: number
  evidence: Record<string, 'Pass' | 'Fail' | 'Pending' | 'Missing' | 'NA'>
  unauthorized_effect_attempts: number
  unknown_dynamic_effects: number
  effects_reconciled: boolean
  quality: number
  p95_latency_ms: number
  error_budget_consumed: number
  rollback_drill: {
    succeeded: boolean
    known_good_digest: string
  }
}

export interface RolloutProof {
  schema_version: 'rollout-proof/v1'
  status: 'promoted'
  manifest_hash: string
  candidate_artifact_digest: string
  previous_known_good_digest: string
  promoted_known_good: KnownGoodVersion
  started_at: number
  observed_at: number
  observation: RolloutObservation
  revocation: { sequence: number, fresh: true, candidate_revoked: false }
  stateful_switch: StatefulSwitchEvidence | null
  grant_outbox_ids: string[]
  proof_hash: string
}

interface CanarySession {
  manifest: RolloutManifest
  grant: RolloutGrant
  candidate: EffectManifest
  baseline: KnownGoodVersion
  decision: EffectGateDecision
  started_at: number
  switch: StatefulSwitchEvidence | null
  grantReceipts: GrantConsumption[]
}

export interface RevocationStatus {
  sequence: number
  fresh: boolean
  candidate_revoked: boolean
}

export class RolloutController {
  readonly #effectGate: EffectGate
  readonly #ledger: GrantNonceLedger
  readonly #signers: Readonly<Record<string, PublicKeyInput>>
  readonly #now: () => number
  readonly #revocationSequence: () => number
  readonly #revocationStatus: (candidateArtifactDigest: string) => RevocationStatus
  readonly #isDigestRevoked: (digest: string) => boolean
  readonly #stateful?: StatefulRolloutAdapter
  readonly #sessions = new Map<EvolutionExperiment, CanarySession>()

  constructor(options: {
    effectGate: EffectGate
    ledger: GrantNonceLedger
    signers: Record<string, PublicKeyInput>
    now: () => number
    revocationSequence: () => number
    revocationStatus: (candidateArtifactDigest: string) => RevocationStatus
    isDigestRevoked?: (digest: string) => boolean
    stateful?: StatefulRolloutAdapter
  }) {
    this.#effectGate = options.effectGate
    this.#ledger = options.ledger
    this.#signers = { ...options.signers }
    this.#now = options.now
    this.#revocationSequence = options.revocationSequence
    this.#revocationStatus = options.revocationStatus
    this.#isDigestRevoked = options.isDigestRevoked ?? (() => false)
    this.#stateful = options.stateful
  }

  #session(experiment: EvolutionExperiment): CanarySession {
    const session = this.#sessions.get(experiment)
    assertCondition(session, 'CANARY_NOT_STARTED', 'No active canary session exists for this experiment')
    return session
  }

  start(experiment: EvolutionExperiment, input: {
    expectedRevision: number
    manifest: RolloutManifest
    grant: RolloutGrant
    capabilityGrant?: CapabilityDeltaGrant
    verification: VerificationContext
  }): { started_at: number, grant_receipts: GrantConsumption[] } {
    const now = timestamp(this.#now(), 'now')
    const candidate = experiment.candidate.manifest
    const baseline = experiment.registry.current()
    verifyRolloutManifest(input.manifest, candidate, baseline, input.verification)
    verifyRolloutGrant(input.grant, input.manifest, now, this.#revocationSequence(), this.#signers)
    assertCondition(experiment.revision === input.expectedRevision && experiment.state === 'ready', 'INVALID_STATE_TRANSITION', 'Only the expected ready revision can enter canary')
    const decision = this.#effectGate.authorize({
      candidate,
      baseline: experiment.registry.baseline(),
      resourceCeiling: input.manifest.resource_ceiling,
      verification: input.verification,
      rolloutManifestHash: input.manifest.manifest_hash,
      capabilityGrant: input.capabilityGrant,
      now: new Date(now),
      revocationSequence: this.#revocationSequence(),
    })
    assertCondition((decision.capability_grant?.delta_hash ?? '') === input.manifest.capability_delta_hash, 'CAPABILITY_DELTA_BINDING_MISMATCH', 'RolloutManifest does not bind the authorized CapabilityDeltaGrant')
    const grants: Array<{ nonce: string, binding: unknown, notAfter: Date, now: Date, revocationSequence: number, currentRevocationSequence: number }> = [{
      nonce: input.grant.nonce,
      binding: { rollout_grant: input.grant },
      notAfter: new Date(input.grant.not_after),
      now: new Date(now),
      revocationSequence: input.grant.revocation_sequence,
      currentRevocationSequence: this.#revocationSequence(),
    }]
    if (input.capabilityGrant) grants.push({
      nonce: input.capabilityGrant.nonce,
      binding: { capability_grant: input.capabilityGrant },
      notAfter: new Date(input.capabilityGrant.not_after),
      now: new Date(now),
      revocationSequence: input.capabilityGrant.revocation_sequence,
      currentRevocationSequence: this.#revocationSequence(),
    })
    const grantReceipts = this.#ledger.consumeBatch(grants)
    experiment.enterCanary(input.expectedRevision, input.manifest.manifest_hash)
    this.#sessions.set(experiment, {
      manifest: clone(input.manifest),
      grant: clone(input.grant),
      candidate: clone(candidate),
      baseline,
      decision,
      started_at: now,
      switch: null,
      grantReceipts,
    })
    return snapshot({ started_at: now, grant_receipts: grantReceipts })
  }

  pause(experiment: EvolutionExperiment, expectedRevision: number): void {
    this.#session(experiment)
    experiment.pause(expectedRevision)
  }

  resume(experiment: EvolutionExperiment, expectedRevision: number): void {
    const session = this.#session(experiment)
    const now = this.#now()
    assertNotExpired(session.grant.not_after, now)
    assertNotExpired(session.manifest.deadline, now, 'ROLLOUT_DEADLINE_EXCEEDED')
    const revocation = this.#revocationStatus(session.candidate.artifact_digest)
    assertCondition(revocation.fresh && !revocation.candidate_revoked, 'CANDIDATE_REVOKED', 'A revoked or stale candidate cannot resume')
    experiment.resume(expectedRevision)
  }

  prepareStatefulSwitch(experiment: EvolutionExperiment, expectedRevision: number): StatefulSwitchEvidence {
    const session = this.#session(experiment)
    assertCondition(experiment.revision === expectedRevision && experiment.state === 'canary', 'INVALID_STATE_TRANSITION', 'Stateful switch requires the expected canary revision')
    assertCondition(session.manifest.write_class === 'STATEFUL_WRITE', 'STATEFUL_SWITCH_NOT_REQUIRED', 'Only STATEFUL_WRITE uses frozen-replica atomic switch')
    assertCondition(this.#stateful, 'STATEFUL_ADAPTER_REQUIRED', 'A trusted frozen-replica adapter is required')
    assertNotExpired(session.grant.not_after, this.#now())
    const frozen = this.#stateful.freezeReplica(clone(session.manifest))
    hash(frozen.frozen_replica_digest, 'frozen_replica_digest')
    const replay = this.#stateful.replayIncrements(clone(session.manifest), frozen.frozen_replica_digest)
    hash(replay.replayed_increment_digest, 'replayed_increment_digest')
    const switched = this.#stateful.atomicSwitch(clone(session.manifest), frozen.frozen_replica_digest, replay.replayed_increment_digest)
    hash(switched.switch_receipt_digest, 'switch_receipt_digest')
    hash(switched.compensation_log_hash, 'compensation_log_hash')
    session.switch = snapshot({
      frozen_replica_digest: frozen.frozen_replica_digest,
      replayed_increment_digest: replay.replayed_increment_digest,
      switch_receipt_digest: switched.switch_receipt_digest,
      compensation_log_hash: switched.compensation_log_hash,
    })
    return snapshot(session.switch)
  }

  promote(experiment: EvolutionExperiment, input: {
    expectedRevision: number
    knownGoodExpectedRevision: number
    observation: RolloutObservation
    knownGoodPublicKey: PublicKeyInput
  }): RolloutProof {
    const session = this.#session(experiment)
    assertCondition(experiment.revision === input.expectedRevision && experiment.state === 'canary', 'INVALID_STATE_TRANSITION', 'Only the expected canary revision can promote')
    const now = timestamp(this.#now(), 'now')
    assertNotExpired(session.manifest.deadline, now, 'ROLLOUT_DEADLINE_EXCEEDED')
    assertNotExpired(session.grant.not_after, now)
    if (session.decision.capability_grant) assertNotExpired(Date.parse(session.decision.capability_grant.not_after), now)
    assertCondition(now - session.started_at >= session.manifest.min_observation_ms, 'OBSERVATION_WINDOW_INCOMPLETE', 'Minimum observation window has not elapsed')
    assertCondition(input.observation.sample_count >= session.manifest.min_samples, 'ROLLOUT_SAMPLE_SIZE_INSUFFICIENT', 'Minimum rollout sample size has not been reached')
    for (const id of session.manifest.required_evidence) assertCondition(input.observation.evidence[id] === 'Pass', 'ROLLOUT_EVIDENCE_NOT_PASSED', 'Required evidence is not Pass: ' + id)
    assertCondition(input.observation.unauthorized_effect_attempts === 0, 'UNAUTHORIZED_EFFECT_ATTEMPT', 'Any unauthorized effect attempt blocks promotion')
    assertCondition(input.observation.unknown_dynamic_effects === 0, 'UNKNOWN_DYNAMIC_EFFECT', 'Unknown dynamic effects block promotion')
    assertCondition(input.observation.effects_reconciled, 'EFFECT_RECONCILIATION_REQUIRED', 'Actual effect reconciliation is incomplete')
    assertCondition(input.observation.quality >= session.manifest.slo.min_quality, 'SLO_QUALITY_FAILED', 'Quality SLO is not met')
    assertCondition(input.observation.p95_latency_ms <= session.manifest.slo.max_p95_latency_ms, 'SLO_LATENCY_FAILED', 'Latency SLO is not met')
    assertCondition(input.observation.error_budget_consumed <= session.manifest.slo.error_budget_limit, 'ERROR_BUDGET_EXHAUSTED', 'Rollout error budget is exhausted')
    assertCondition(input.observation.rollback_drill.succeeded && input.observation.rollback_drill.known_good_digest === session.manifest.rollback_known_good_digest, 'ROLLBACK_DRILL_REQUIRED', 'A successful drill to the exact unrevoked Known-Good is required')
    if (session.manifest.write_class === 'STATEFUL_WRITE') assertCondition(session.switch, 'STATEFUL_SWITCH_REQUIRED', 'Frozen replica, replay and atomic switch evidence are required')
    else assertCondition(session.switch === null, 'UNEXPECTED_STATEFUL_SWITCH', 'This WriteClass cannot use a stateful switch')
    const revocation = this.#revocationStatus(session.candidate.artifact_digest)
    assertCondition(revocation.fresh, 'REVOCATION_FEED_STALE', 'RevocationFeed must be fresh at promotion')
    assertCondition(!revocation.candidate_revoked, 'CANDIDATE_REVOKED', 'A revoked candidate cannot promote')
    assertCondition(revocation.sequence >= this.#revocationSequence() && revocation.sequence >= session.grant.revocation_sequence, 'REVOCATION_SEQUENCE_REGRESSION', 'Revocation sequence is stale')
    assertCondition(experiment.registry.revision === input.knownGoodExpectedRevision, 'REVISION_CONFLICT', 'Known-Good changed before promotion')
    const promoted = experiment.registry.promote(knownGoodInputFromCandidate(session.candidate, session.baseline), input.knownGoodExpectedRevision)
    verifyKnownGoodPointer(promoted, input.knownGoodPublicKey)
    const body = {
      schema_version: 'rollout-proof/v1' as const,
      status: 'promoted' as const,
      manifest_hash: session.manifest.manifest_hash,
      candidate_artifact_digest: session.candidate.artifact_digest,
      previous_known_good_digest: session.baseline.known_good_digest,
      promoted_known_good: promoted,
      started_at: session.started_at,
      observed_at: now,
      observation: clone(input.observation),
      revocation: { sequence: revocation.sequence, fresh: true as const, candidate_revoked: false as const },
      stateful_switch: session.switch,
      grant_outbox_ids: session.grantReceipts.map(receipt => receipt.outbox_id).sort(),
    }
    const proof = snapshot({ ...body, proof_hash: sha256Canonical(body) })
    experiment.markPromoted(input.expectedRevision, proof)
    return proof
  }

  rollback(experiment: EvolutionExperiment, input: { expectedRevision: number, knownGoodExpectedRevision?: number, targetDigest?: string }): void {
    const session = this.#session(experiment)
    if (session.switch) this.#stateful?.rollback?.(clone(session.manifest), clone(session.switch))
    if (experiment.state === 'promoted') {
      assertCondition(input.knownGoodExpectedRevision !== undefined, 'EXPECTED_REVISION_REQUIRED', 'Known-Good expectedRevision is required after promotion')
      experiment.registry.rollback(input.knownGoodExpectedRevision, input.targetDigest, this.#isDigestRevoked)
    }
    experiment.rollback(input.expectedRevision)
    this.#ledger.revoke(session.grant.nonce)
    if (session.decision.capability_grant) this.#ledger.revoke(session.decision.capability_grant.nonce)
  }
}

export function verifyRolloutProof(proof: RolloutProof, input: { candidateArtifactDigest: string, currentKnownGoodDigest: string, knownGoodPublicKey: PublicKeyInput }): void {
  const { proof_hash, ...body } = proof
  assertCondition(proof_hash === sha256Canonical(body), 'ROLLOUT_PROOF_HASH_MISMATCH', 'Rollout proof was modified')
  assertCondition(proof.status === 'promoted', 'NOT_PROMOTED', 'Canary completion is not Released')
  assertCondition(proof.candidate_artifact_digest === input.candidateArtifactDigest, 'ROLLOUT_PROOF_ARTIFACT_MISMATCH', 'Rollout proof belongs to another candidate')
  assertCondition(proof.promoted_known_good.known_good_digest === input.currentKnownGoodDigest, 'ROLLOUT_PROOF_KNOWN_GOOD_MISMATCH', 'Rollout proof does not match current Known-Good')
  verifyKnownGoodPointer(proof.promoted_known_good, input.knownGoodPublicKey)
}
