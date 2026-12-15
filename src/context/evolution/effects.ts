import {
  buildCapabilityDeltaItems,
  computeWriteClass,
  covered,
  dynamicEdgeIdentity,
  equivalentRewrite,
  validateCapabilityDeltaGrant,
  validateEffectManifest,
  type CapabilityDeltaGrant,
  type CapabilityDeltaItem,
  type EffectBaseline,
  type EffectManifest,
  type EvidenceIssue,
  type VerificationContext,
  type WriteClass,
} from '../../evidence/effect.ts'
import {
  assertCondition,
  assertNotExpired,
  clone,
  resourceWithin,
  sha256Canonical,
  snapshot,
  text,
  uint,
  type ResourceScope,
} from './common.ts'

export interface EffectGateInput {
  candidate: EffectManifest
  baseline: EffectBaseline & { current_artifact_digest?: string }
  resourceCeiling: ResourceScope
  verification: VerificationContext
  rolloutManifestHash: string
  capabilityGrant?: CapabilityDeltaGrant
  now: Date
  revocationSequence?: number
}

export interface EffectGateDecision {
  disposition: 'equivalent' | 'human_required' | 'approved_delta' | 'forbidden'
  write_class: WriteClass
  issues: EvidenceIssue[]
  delta_items: CapabilityDeltaItem[]
  capability_grant?: CapabilityDeltaGrant
}

export class EffectGate {
  readonly #approvedHumanGrantIds: ReadonlySet<string>

  constructor(options: { approvedHumanGrantIds: readonly string[] }) {
    this.#approvedHumanGrantIds = new Set(options.approvedHumanGrantIds)
  }

  inspect(input: EffectGateInput): EffectGateDecision {
    const validation = validateEffectManifest(input.candidate, input.verification)
    const issues = [...validation.issues]
    if (input.candidate.known_good_digest !== input.baseline.known_good_digest) {
      issues.push({ code: 'effect.stale_known_good', path: '$.known_good_digest', message: 'Candidate must bind the current active Known-Good, not a parent or historical baseline' })
    }
    if (!validation.valid || issues.length > 0) {
      return snapshot({ disposition: 'forbidden', write_class: 'FORBIDDEN_AUTO', issues, delta_items: [] })
    }
    try {
      for (const tuple of input.candidate.effects) resourceWithin(tuple.resource, input.resourceCeiling, 'candidate.resource')
    } catch (error) {
      issues.push({ code: 'effect.resource_ceiling', path: '$.effects', message: error instanceof Error ? error.message : String(error) })
      return snapshot({ disposition: 'forbidden', write_class: 'FORBIDDEN_AUTO', issues, delta_items: [] })
    }
    const writeClass = computeWriteClass(input.candidate, input.verification)
    if (writeClass === 'FORBIDDEN_AUTO') {
      return snapshot({ disposition: 'forbidden', write_class: writeClass, issues, delta_items: [] })
    }
    let deltaItems: CapabilityDeltaItem[]
    try {
      deltaItems = buildCapabilityDeltaItems(input.candidate, input.baseline)
    } catch (error) {
      issues.push({ code: 'effect.dynamic_unresolved', path: '$.dynamic_edges', message: error instanceof Error ? error.message : String(error) })
      return snapshot({ disposition: 'forbidden', write_class: 'FORBIDDEN_AUTO', issues, delta_items: [] })
    }
    const approvedDependencies = new Set(input.baseline.approved_dependency_digests ?? [])
    const unapprovedDependency = input.candidate.dependency_digests.some(digest => !approvedDependencies.has(digest))
    const equivalent = deltaItems.length === 0 && !unapprovedDependency && !input.candidate.safety_boundary_changed && equivalentRewrite(input.candidate, {
      ...input.baseline,
      current_artifact_digest: input.candidate.artifact_digest,
      verification: input.verification,
    })
    if (equivalent) return snapshot({ disposition: 'equivalent', write_class: writeClass, issues, delta_items: deltaItems })
    if (!input.capabilityGrant) return snapshot({ disposition: 'human_required', write_class: writeClass, issues, delta_items: deltaItems })
    if (!this.#approvedHumanGrantIds.has(input.capabilityGrant.human_grant_id)) {
      return snapshot({ disposition: 'human_required', write_class: writeClass, issues, delta_items: deltaItems })
    }
    const grantValidation = validateCapabilityDeltaGrant(input.capabilityGrant, {
      candidate_manifest: input.candidate,
      baseline: input.baseline,
      verification: input.verification,
      now: input.now,
    })
    issues.push(...grantValidation.issues)
    if (input.capabilityGrant.rollout_manifest_hash !== input.rolloutManifestHash) {
      issues.push({ code: 'delta.rollout_binding', path: '$.rollout_manifest_hash', message: 'CapabilityDeltaGrant is not bound to this RolloutManifest' })
    }
    if (input.revocationSequence !== undefined && input.capabilityGrant.revocation_sequence < input.revocationSequence) {
      issues.push({ code: 'delta.revoked', path: '$.revocation_sequence', message: 'CapabilityDeltaGrant predates the current revocation sequence' })
    }
    if (!grantValidation.valid || issues.length > 0) return snapshot({ disposition: 'forbidden', write_class: writeClass, issues, delta_items: deltaItems })
    return snapshot({ disposition: 'approved_delta', write_class: writeClass, issues, delta_items: deltaItems, capability_grant: clone(input.capabilityGrant) })
  }

  authorize(input: EffectGateInput): EffectGateDecision {
    const decision = this.inspect(input)
    assertCondition(decision.disposition === 'equivalent' || decision.disposition === 'approved_delta', 'EFFECT_NOT_AUTHORIZED', 'Candidate effects require a valid human-approved exact CapabilityDeltaGrant', { issues: decision.issues, disposition: decision.disposition })
    return decision
  }
}

export interface GrantConsumption {
  nonce: string
  binding_digest: string
  outbox_id: string
  consumed_at: number
  revocation_sequence: number
}

export type AtomicRunner = <T>(work: () => T) => T

/** Synchronous check + consume + outbox commit; the adapter must make all three durable atomically. */
export class GrantNonceLedger {
  readonly #consumed = new Map<string, GrantConsumption>()
  readonly #revoked = new Set<string>()
  readonly #atomic: AtomicRunner

  constructor(options: { atomic?: AtomicRunner } = {}) {
    this.#atomic = options.atomic ?? (work => work())
  }

  consume(input: { nonce: string, binding: unknown, notAfter: Date, now: Date, revocationSequence: number, currentRevocationSequence: number }): GrantConsumption {
    return this.consumeBatch([input])[0]
  }

  consumeBatch(inputs: Array<{ nonce: string, binding: unknown, notAfter: Date, now: Date, revocationSequence: number, currentRevocationSequence: number }>): GrantConsumption[] {
    return this.#atomic(() => {
      const unique = new Set<string>()
      const prepared = inputs.map(input => {
        const nonce = text(input.nonce, 'nonce')
        assertCondition(!unique.has(nonce), 'GRANT_REPLAY', 'A nonce cannot occur twice in one atomic batch')
        unique.add(nonce)
        assertCondition(!this.#revoked.has(nonce), 'GRANT_REVOKED', 'The grant nonce is revoked')
        assertCondition(!this.#consumed.has(nonce), 'GRANT_REPLAY', 'A terminal grant nonce cannot be replayed')
        assertNotExpired(input.notAfter.getTime(), input.now.getTime())
        uint(input.revocationSequence, 'revocation_sequence')
        assertCondition(input.revocationSequence >= input.currentRevocationSequence, 'GRANT_REVOKED', 'The grant predates the current revocation high-water mark')
        const bindingDigest = sha256Canonical(input.binding)
        return {
          nonce,
          binding_digest: bindingDigest,
          outbox_id: sha256Canonical({ domain: 'evolution-grant-outbox/v1', nonce, binding_digest: bindingDigest }),
          consumed_at: input.now.getTime(),
          revocation_sequence: input.revocationSequence,
        }
      })
      for (const receipt of prepared) this.#consumed.set(receipt.nonce, receipt)
      return snapshot(prepared)
    })
  }

  revoke(nonce: string): void {
    this.#revoked.add(text(nonce, 'nonce'))
  }

  has(nonce: string): boolean { return this.#consumed.has(nonce) }

  outbox(): GrantConsumption[] { return snapshot([...this.#consumed.values()]) }
}

const WRITE_CLASS_RISK: Record<WriteClass, number> = {
  READ_ONLY: 0,
  SINGLE_DEVICE_WRITE: 1,
  STATEFUL_WRITE: 2,
  FORBIDDEN_AUTO: 3,
}

/** Authorize actual runtime tuples before side effects; excess is never added to the baseline. */
export function authorizeActualEffects(input: {
  actual: EffectManifest
  candidateArtifactDigest: string
  baseline: EffectBaseline
  capabilityGrant?: CapabilityDeltaGrant
  maximumWriteClass: WriteClass
  resourceCeiling: ResourceScope
  verification: VerificationContext
}): void {
  const validation = validateEffectManifest(input.actual, input.verification)
  assertCondition(validation.valid, 'RUNTIME_EFFECT_INVALID', 'Unknown or invalid runtime effects are rejected before execution', { issues: validation.issues })
  assertCondition(input.actual.artifact_digest === input.candidateArtifactDigest, 'ARTIFACT_BINDING_MISMATCH', 'Runtime effects belong to a different artifact')
  assertCondition(input.actual.known_good_digest === input.baseline.known_good_digest, 'KNOWN_GOOD_BASE_MISMATCH', 'Runtime effects use a stale Known-Good baseline')
  const actualWriteClass = computeWriteClass(input.actual, input.verification)
  assertCondition(actualWriteClass !== 'FORBIDDEN_AUTO' && WRITE_CLASS_RISK[actualWriteClass] <= WRITE_CLASS_RISK[input.maximumWriteClass], 'WRITE_CLASS_ESCALATION', 'Actual effects exceed the RolloutManifest WriteClass')
  const grantedTuples = input.capabilityGrant?.items.flatMap(item => item.candidate_tuple ? [item.candidate_tuple] : []) ?? []
  for (const tuple of input.actual.effects) {
    assertCondition(covered(tuple, input.baseline.effects) || covered(tuple, grantedTuples), 'UNAUTHORIZED_EFFECT_ATTEMPT', 'Actual tuple is outside Known-Good and the exact approved candidate tuple')
    resourceWithin(tuple.resource, input.resourceCeiling, 'actual.resource')
  }
  const baselineEdges = new Set(input.baseline.dynamic_edges.map(dynamicEdgeIdentity))
  const grantedEdges = new Set((input.capabilityGrant?.items.flatMap(item => item.added_edge ? [item.added_edge] : []) ?? []).map(dynamicEdgeIdentity))
  for (const edge of input.actual.dynamic_edges) {
    assertCondition(edge.resolution === 'resolved', 'UNKNOWN_DYNAMIC_EFFECT', 'Unresolved dynamic effects are rejected')
    const identity = dynamicEdgeIdentity(edge)
    assertCondition(baselineEdges.has(identity) || grantedEdges.has(identity), 'UNAUTHORIZED_DYNAMIC_EDGE', 'Actual dynamic edge is outside Known-Good and the approved delta')
  }
}
