import type { DynamicEdge, EffectBaseline, EffectTuple } from '../../evidence/effect.ts'
import {
  assertCondition,
  clone,
  deepFreeze,
  hash,
  sha256Canonical,
  signCanonical,
  snapshot,
  text,
  uint,
  verifyCanonical,
  type PrivateKeyInput,
  type PublicKeyInput,
} from './common.ts'

export const KNOWN_GOOD_SIGNATURE_DOMAIN = 'agentos-evolution/known-good/v1'

export interface KnownGoodInput extends EffectBaseline {
  artifact_digest: string
  approved_dependency_digests: readonly string[]
}

export interface KnownGoodVersion extends KnownGoodInput {
  generation: number
  previous_digest: string
  reason: 'genesis' | 'promotion' | 'rollback'
  signer_id: string
  signature: string
  revoked: boolean
}

export interface KnownGoodSigner {
  signerId: string
  privateKey: PrivateKeyInput
  publicKey: PublicKeyInput
}

function pointerBody(value: KnownGoodVersion): Record<string, unknown> {
  return {
    artifact_digest: value.artifact_digest,
    known_good_digest: value.known_good_digest,
    effects: value.effects,
    dynamic_edges: value.dynamic_edges,
    approved_dependency_digests: value.approved_dependency_digests,
    generation: value.generation,
    previous_digest: value.previous_digest,
    reason: value.reason,
    signer_id: value.signer_id,
    revoked: false,
  }
}

function signPointer(value: KnownGoodVersion, signer: KnownGoodSigner): KnownGoodVersion {
  const body = pointerBody(value)
  return { ...value, signature: signCanonical(KNOWN_GOOD_SIGNATURE_DOMAIN, body, signer.privateKey) }
}

export function verifyKnownGoodPointer(value: KnownGoodVersion, publicKey: PublicKeyInput): void {
  hash(value.known_good_digest, 'known_good_digest')
  hash(value.artifact_digest, 'artifact_digest')
  uint(value.generation, 'generation', 1)
  assertCondition(value.revoked === false, 'KNOWN_GOOD_REVOKED', 'A revoked Known-Good pointer cannot be used')
  const expected = sha256Canonical({
    artifact_digest: value.artifact_digest,
    effects: value.effects,
    dynamic_edges: value.dynamic_edges,
    approved_dependency_digests: value.approved_dependency_digests,
    generation: value.generation,
    previous_digest: value.previous_digest,
    reason: value.reason,
  })
  assertCondition(value.known_good_digest === expected, 'KNOWN_GOOD_DIGEST_MISMATCH', 'The Known-Good self-digest is invalid')
  assertCondition(verifyCanonical(KNOWN_GOOD_SIGNATURE_DOMAIN, pointerBody(value), value.signature, publicKey), 'KNOWN_GOOD_SIGNATURE_INVALID', 'The trusted control-plane Known-Good signature is invalid')
}

/** A revision-checked, signed monotonic pointer with non-destructive rollback. */
export class KnownGoodRegistry {
  readonly #signer: KnownGoodSigner
  readonly #history = new Map<string, KnownGoodVersion>()
  #current: KnownGoodVersion
  #revision = 1

  constructor(initial: KnownGoodInput, signer: KnownGoodSigner) {
    hash(initial.artifact_digest, 'artifact_digest')
    const unsigned: KnownGoodVersion = {
      ...clone(initial),
      generation: 1,
      previous_digest: '',
      reason: 'genesis',
      signer_id: text(signer.signerId, 'signer_id'),
      signature: '',
      revoked: false,
    }
    unsigned.known_good_digest = sha256Canonical({
      artifact_digest: unsigned.artifact_digest,
      effects: unsigned.effects,
      dynamic_edges: unsigned.dynamic_edges,
      approved_dependency_digests: unsigned.approved_dependency_digests,
      generation: unsigned.generation,
      previous_digest: unsigned.previous_digest,
      reason: unsigned.reason,
    })
    this.#signer = signer
    this.#current = signPointer(unsigned, signer)
    verifyKnownGoodPointer(this.#current, signer.publicKey)
    this.#history.set(this.#current.known_good_digest, this.#current)
  }

  get revision(): number { return this.#revision }

  current(): KnownGoodVersion {
    return snapshot(this.#current)
  }

  baseline(): EffectBaseline & { current_artifact_digest: string } {
    return snapshot({
      known_good_digest: this.#current.known_good_digest,
      current_artifact_digest: this.#current.artifact_digest,
      effects: this.#current.effects,
      dynamic_edges: this.#current.dynamic_edges,
      approved_dependency_digests: this.#current.approved_dependency_digests,
    })
  }

  history(): KnownGoodVersion[] {
    return snapshot([...this.#history.values()].sort((a, b) => a.generation - b.generation))
  }

  #assertRevision(expectedRevision: number): void {
    assertCondition(expectedRevision === this.#revision, 'REVISION_CONFLICT', 'The Known-Good registry changed concurrently', { expectedRevision, actualRevision: this.#revision })
  }

  #commit(input: KnownGoodInput, reason: 'promotion' | 'rollback', expectedRevision: number): KnownGoodVersion {
    this.#assertRevision(expectedRevision)
    assertCondition(!this.#current.revoked || reason === 'rollback', 'KNOWN_GOOD_REVOKED', 'A revoked current Known-Good can only be replaced by rollback')
    assertCondition(input.artifact_digest !== this.#current.artifact_digest || reason === 'rollback', 'KNOWN_GOOD_NOT_ADVANCED', 'Promotion must bind a different candidate artifact')
    const unsigned: KnownGoodVersion = {
      ...clone(input),
      generation: this.#current.generation + 1,
      previous_digest: this.#current.known_good_digest,
      reason,
      signer_id: this.#signer.signerId,
      signature: '',
      revoked: false,
    }
    unsigned.known_good_digest = sha256Canonical({
      artifact_digest: unsigned.artifact_digest,
      effects: unsigned.effects,
      dynamic_edges: unsigned.dynamic_edges,
      approved_dependency_digests: unsigned.approved_dependency_digests,
      generation: unsigned.generation,
      previous_digest: unsigned.previous_digest,
      reason: unsigned.reason,
    })
    const next = signPointer(unsigned, this.#signer)
    verifyKnownGoodPointer(next, this.#signer.publicKey)
    this.#history.set(next.known_good_digest, next)
    this.#current = next
    this.#revision += 1
    return snapshot(next)
  }

  promote(input: KnownGoodInput, expectedRevision: number): KnownGoodVersion {
    assertCondition(input.known_good_digest === this.#current.known_good_digest, 'KNOWN_GOOD_BASE_MISMATCH', 'Promotion must start from the current Known-Good baseline')
    return this.#commit(input, 'promotion', expectedRevision)
  }

  rollback(expectedRevision: number, targetDigest?: string, isRevoked: (digest: string) => boolean = () => false): KnownGoodVersion {
    this.#assertRevision(expectedRevision)
    const candidates = [...this.#history.values()]
      .filter(item => item.known_good_digest !== this.#current.known_good_digest && item.generation < this.#current.generation)
      .sort((a, b) => b.generation - a.generation)
    const target = targetDigest === undefined
      ? candidates.find(item => !item.revoked && !isRevoked(item.known_good_digest) && !isRevoked(item.artifact_digest))
      : candidates.find(item => item.known_good_digest === targetDigest)
    assertCondition(target, 'ROLLBACK_POINT_NOT_FOUND', 'No matching historical Known-Good rollback point exists')
    assertCondition(!target.revoked && !isRevoked(target.known_good_digest) && !isRevoked(target.artifact_digest), 'ROLLBACK_POINT_REVOKED', 'A revoked Known-Good cannot be restored')
    return this.#commit({
      artifact_digest: target.artifact_digest,
      known_good_digest: this.#current.known_good_digest,
      effects: target.effects,
      dynamic_edges: target.dynamic_edges,
      approved_dependency_digests: target.approved_dependency_digests,
    }, 'rollback', expectedRevision)
  }

  revoke(knownGoodDigest: string, expectedRevision: number): void {
    this.#assertRevision(expectedRevision)
    const target = this.#history.get(knownGoodDigest)
    assertCondition(target, 'KNOWN_GOOD_NOT_FOUND', 'The Known-Good pointer does not exist')
    assertCondition(target !== this.#current, 'CURRENT_KNOWN_GOOD_REQUIRES_ROLLBACK', 'Roll back before revoking the active Known-Good')
    this.#history.set(knownGoodDigest, { ...target, revoked: true })
    this.#revision += 1
  }
}

export function knownGoodInputFromCandidate(candidate: {
  artifact_digest: string
  known_good_digest: string
  effects: readonly EffectTuple[]
  dynamic_edges: readonly DynamicEdge[]
  dependency_digests: readonly string[]
}, baseline: KnownGoodVersion): KnownGoodInput {
  return deepFreeze({
    artifact_digest: candidate.artifact_digest,
    known_good_digest: candidate.known_good_digest,
    effects: clone(candidate.effects),
    dynamic_edges: clone(candidate.dynamic_edges),
    approved_dependency_digests: [...baseline.approved_dependency_digests, ...candidate.dependency_digests].filter((item, index, all) => all.indexOf(item) === index).sort(),
  })
}
