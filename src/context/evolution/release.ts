import {
  assertCondition,
  assertNotExpired,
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
import type { KnownGoodRegistry } from './known-good.ts'
import { verifyRolloutProof, type RolloutProof } from './rollout.ts'

export const RELEASE_SIGNATURE_DOMAIN = 'agentos-evolution/release-manifest/v1'
export const RELEASE_EVALUATION_SIGNATURE_DOMAIN = 'agentos-evolution/release-evaluation/v1'
export const REVOCATION_FEED_SIGNATURE_DOMAIN = 'agentos-evolution/revocation-feed/v1'
export const DISTRIBUTION_PLATFORMS = [
  { os: 'macos', arch: 'arm64' },
  { os: 'macos', arch: 'x64' },
  { os: 'windows', arch: 'x64' },
  { os: 'windows', arch: 'arm64' },
] as const
export const P0_010_DIMENSIONS = ['quality', 'safety', 'privacy', 'performance', 'cost'] as const

export interface ReleaseTarget {
  channel: 'local' | 'distribution'
  device_id: string
  device_generation: number
  os: 'macos' | 'windows' | ''
  arch: 'arm64' | 'x64' | ''
}

export interface PlatformTarget {
  os: 'macos' | 'windows'
  arch: 'arm64' | 'x64'
  final_artifact_digest: string
}

export interface ReleaseManifest {
  schema_version: 'release/v1'
  channel: 'LocalRelease' | 'DistributionRelease'
  target: ReleaseTarget
  candidate_artifact_digest: string
  platform_targets: PlatformTarget[]
  source_digest: string
  build_digest: string
  policy_version: string
  evaluator_identity: string
  evaluation_report_hash: string
  known_good_digest: string
  rollback_known_good_digest: string
  migration_compatibility: string
  security_epoch: number
  signer_id: string
  release_counter: number
  issued_at: number
  not_after: number
  applicable_dimensions: string[]
  signature: string
}

export function releaseManifestDigest(manifest: ReleaseManifest): string {
  const { signature, ...body } = manifest
  return sha256Canonical(body)
}

export function signReleaseManifest(input: Omit<ReleaseManifest, 'signature'>, privateKey: PrivateKeyInput): ReleaseManifest {
  return snapshot({ ...clone(input), signature: signCanonical(RELEASE_SIGNATURE_DOMAIN, input, privateKey) })
}

function platformKey(platform: { os: string, arch: string }): string { return platform.os + '/' + platform.arch }

export function verifyReleaseManifest(manifest: ReleaseManifest, options: {
  signers: Readonly<Record<string, PublicKeyInput>>
  now: number
  minimumSecurityEpoch?: number
  releaseCounterHighWater?: number
}): void {
  assertCondition(manifest.schema_version === 'release/v1', 'RELEASE_SCHEMA_INVALID', 'Expected release/v1')
  oneOf(manifest.channel, ['LocalRelease', 'DistributionRelease'] as const, 'channel')
  for (const field of ['candidate_artifact_digest', 'source_digest', 'build_digest', 'evaluation_report_hash', 'known_good_digest', 'rollback_known_good_digest'] as const) hash(manifest[field], field)
  text(manifest.policy_version, 'policy_version')
  text(manifest.evaluator_identity, 'evaluator_identity')
  text(manifest.migration_compatibility, 'migration_compatibility')
  uint(manifest.security_epoch, 'security_epoch', 1)
  uint(manifest.release_counter, 'release_counter', 1)
  timestamp(manifest.issued_at, 'issued_at')
  timestamp(manifest.not_after, 'not_after')
  assertCondition(manifest.issued_at <= options.now, 'RELEASE_TIME_INVALID', 'Release was issued in the future')
  assertNotExpired(manifest.not_after, options.now, 'RELEASE_EXPIRED')
  assertCondition(manifest.security_epoch >= (options.minimumSecurityEpoch ?? 1), 'SECURITY_EPOCH_REGRESSION', 'Release security epoch is stale')
  assertCondition(manifest.release_counter > (options.releaseCounterHighWater ?? 0), 'RELEASE_COUNTER_REPLAY', 'Release counter must advance monotonically')
  assertCondition(manifest.applicable_dimensions.length > 0 && new Set(manifest.applicable_dimensions).size === manifest.applicable_dimensions.length, 'RELEASE_DIMENSIONS_INVALID', 'Applicable evidence dimensions must be unique and non-empty')
  const keys = manifest.platform_targets.map(platformKey)
  assertCondition(new Set(keys).size === keys.length, 'PLATFORM_DUPLICATE', 'Release platforms must be unique')
  for (const target of manifest.platform_targets) hash(target.final_artifact_digest, 'final_artifact_digest')
  if (manifest.channel === 'LocalRelease') {
    assertCondition(manifest.target.channel === 'local', 'RELEASE_TARGET_MISMATCH', 'LocalRelease requires a local target')
    text(manifest.target.device_id, 'target.device_id')
    uint(manifest.target.device_generation, 'target.device_generation', 1)
    oneOf(manifest.target.os, ['macos', 'windows'] as const, 'target.os')
    oneOf(manifest.target.arch, ['arm64', 'x64'] as const, 'target.arch')
    assertCondition(manifest.platform_targets.length === 1 && manifest.platform_targets[0].os === manifest.target.os && manifest.platform_targets[0].arch === manifest.target.arch, 'LOCAL_PLATFORM_MISMATCH', 'LocalRelease binds exactly its current platform final artifact')
  } else {
    assertCondition(manifest.target.channel === 'distribution', 'RELEASE_TARGET_MISMATCH', 'DistributionRelease requires a distribution target')
    assertCondition(manifest.target.device_id === '' && manifest.target.device_generation === 0 && manifest.target.os === '' && manifest.target.arch === '', 'DISTRIBUTION_DEVICE_BINDING_FORBIDDEN', 'DistributionRelease cannot inherit a device or generation target')
    const actual = [...keys].sort()
    const expected = DISTRIBUTION_PLATFORMS.map(platformKey).sort()
    assertCondition(JSON.stringify(actual) === JSON.stringify(expected), 'FOUR_PLATFORM_EVIDENCE_REQUIRED', 'DistributionRelease requires macOS arm64/x64 and Windows x64/arm64 targets')
    for (const dimension of P0_010_DIMENSIONS) assertCondition(manifest.applicable_dimensions.includes(dimension), 'P0_010_DIMENSION_MISSING', 'DistributionRelease is missing ' + dimension)
  }
  const publicKey = options.signers[manifest.signer_id]
  assertCondition(publicKey, 'UNTRUSTED_SIGNER', 'Release signer is not trusted')
  const { signature, ...body } = manifest
  assertCondition(verifyCanonical(RELEASE_SIGNATURE_DOMAIN, body, signature, publicKey), 'RELEASE_SIGNATURE_INVALID', 'ReleaseManifest Ed25519 signature is invalid')
}

export interface ReleaseEvaluationReport {
  schema_version: 'release-evaluation/v1'
  evaluator_identity: string
  candidate_artifact_digest: string
  source_digest: string
  build_digest: string
  platform_pre_sign_digests: Record<string, string>
  dimensions: Record<string, 'Pass' | 'Fail' | 'Pending' | 'Missing' | 'NA'>
  signature: string
}

export function signReleaseEvaluationReport(input: Omit<ReleaseEvaluationReport, 'schema_version' | 'signature'>, privateKey: PrivateKeyInput): ReleaseEvaluationReport {
  const body = { schema_version: 'release-evaluation/v1' as const, ...clone(input) }
  return snapshot({ ...body, signature: signCanonical(RELEASE_EVALUATION_SIGNATURE_DOMAIN, body, privateKey) })
}

export function verifyReleaseEvaluationReport(report: ReleaseEvaluationReport, manifest: ReleaseManifest, evaluators: Readonly<Record<string, PublicKeyInput>>): void {
  assertCondition(report.schema_version === 'release-evaluation/v1', 'EVALUATION_REPORT_INVALID', 'Expected release-evaluation/v1')
  assertCondition(report.evaluator_identity === manifest.evaluator_identity, 'EVALUATOR_IDENTITY_MISMATCH', 'Release evaluator identity mismatch')
  assertCondition(report.candidate_artifact_digest === manifest.candidate_artifact_digest && report.source_digest === manifest.source_digest && report.build_digest === manifest.build_digest, 'EVALUATION_BINDING_MISMATCH', 'Evaluation measured another source, build or candidate')
  assertCondition(manifest.evaluation_report_hash === sha256Canonical(report), 'EVALUATION_REPORT_HASH_MISMATCH', 'ReleaseManifest does not bind this exact signed evaluation report')
  for (const dimension of manifest.applicable_dimensions) assertCondition(report.dimensions[dimension] === 'Pass', 'RELEASE_EVALUATION_NOT_PASSED', 'Required P0-010 dimension is not Pass: ' + dimension)
  const publicKey = evaluators[report.evaluator_identity]
  assertCondition(publicKey, 'UNTRUSTED_EVALUATOR', 'Independent evaluator is not trusted')
  const { signature, ...body } = report
  assertCondition(verifyCanonical(RELEASE_EVALUATION_SIGNATURE_DOMAIN, body, signature, publicKey), 'EVALUATION_REPORT_SIGNATURE_INVALID', 'Evaluation report signature is invalid')
}

export interface PlatformEvidence {
  os: 'macos' | 'windows'
  arch: 'arm64' | 'x64'
  pre_sign_artifact_digest: string
  final_artifact_digest: string
  vendor_signature_digest: string
  notarization_digest: string
  staple_digest: string
  finalization_steps: string[]
  install_upgrade_passed: boolean
}

export function verifyPlatformEvidence(manifest: ReleaseManifest, evaluation: ReleaseEvaluationReport, evidence: PlatformEvidence[]): void {
  const expected = manifest.channel === 'DistributionRelease' ? DISTRIBUTION_PLATFORMS.map(platformKey) : manifest.platform_targets.map(platformKey)
  const actual = evidence.map(platformKey)
  assertCondition(new Set(actual).size === actual.length, 'PLATFORM_EVIDENCE_DUPLICATE', 'Duplicate platform evidence is forbidden')
  assertCondition(JSON.stringify([...actual].sort()) === JSON.stringify([...expected].sort()), 'PLATFORM_EVIDENCE_MISSING', 'Required platform evidence is missing or substituted')
  for (const item of evidence) {
    const key = platformKey(item)
    const target = manifest.platform_targets.find(platform => platformKey(platform) === key)
    assertCondition(target, 'PLATFORM_NOT_IN_RELEASE', 'Evidence platform is absent from ReleaseManifest')
    hash(item.pre_sign_artifact_digest, 'pre_sign_artifact_digest')
    hash(item.vendor_signature_digest, 'vendor_signature_digest')
    assertCondition(evaluation.platform_pre_sign_digests[key] === item.pre_sign_artifact_digest, 'PRE_SIGN_EVALUATION_MISMATCH', 'Evaluation pre-sign digest does not match this platform')
    assertCondition(item.final_artifact_digest === target.final_artifact_digest, 'FINAL_ARTIFACT_DIGEST_MISMATCH', 'Final artifact digest was not rebound after signing/notarization/staple')
    const steps = item.os === 'macos'
      ? ['pre-sign-evaluated', 'vendor-signed', 'notarized', 'stapled', 'final-digest']
      : ['pre-sign-evaluated', 'vendor-signed', 'final-digest']
    assertCondition(JSON.stringify(item.finalization_steps) === JSON.stringify(steps), 'FINALIZATION_ORDER_INVALID', 'pre-sign evaluation → vendor signing/notarization/staple → final digest order is required')
    if (item.os === 'macos') {
      hash(item.notarization_digest, 'notarization_digest')
      hash(item.staple_digest, 'staple_digest')
    } else {
      assertCondition(item.notarization_digest === '' && item.staple_digest === '', 'WINDOWS_NOTARIZATION_FIELD_INVALID', 'Windows evidence must not claim macOS notarization')
    }
    assertCondition(item.install_upgrade_passed, 'INSTALL_UPGRADE_EVIDENCE_REQUIRED', 'Install/upgrade verification did not pass')
  }
}

export interface ReleaseRevocationFeed {
  schema_version: 'release-revocation-feed/v1'
  sequence: number
  previous_digest: string
  issued_at: number
  not_after: number
  revoked_digests: string[]
  signer_id: string
  feed_digest: string
  signature: string
}

export function signReleaseRevocationFeed(input: Omit<ReleaseRevocationFeed, 'schema_version' | 'feed_digest' | 'signature'>, privateKey: PrivateKeyInput): ReleaseRevocationFeed {
  const body = { schema_version: 'release-revocation-feed/v1' as const, ...clone(input), revoked_digests: [...input.revoked_digests].sort() }
  const feedDigest = sha256Canonical(body)
  const signed = { ...body, feed_digest: feedDigest }
  return snapshot({ ...signed, signature: signCanonical(REVOCATION_FEED_SIGNATURE_DOMAIN, signed, privateKey) })
}

export function verifyReleaseRevocationFeed(feed: ReleaseRevocationFeed, options: {
  signers: Readonly<Record<string, PublicKeyInput>>
  now: number
  expectedPreviousDigest: string
  expectedSequence: number
}): void {
  assertCondition(feed.schema_version === 'release-revocation-feed/v1', 'REVOCATION_FEED_INVALID', 'Expected release-revocation-feed/v1')
  assertCondition(feed.sequence === options.expectedSequence, 'REVOCATION_SEQUENCE_REPLAY', 'Revocation sequence must advance by exactly one')
  assertCondition(feed.previous_digest === options.expectedPreviousDigest, 'REVOCATION_CHAIN_BROKEN', 'RevocationFeed previous digest does not match the trusted head')
  assertCondition(feed.issued_at <= options.now, 'REVOCATION_FEED_TIME_INVALID', 'RevocationFeed was issued in the future')
  assertNotExpired(feed.not_after, options.now, 'REVOCATION_FEED_EXPIRED')
  const { feed_digest, signature, ...body } = feed
  assertCondition(feed_digest === sha256Canonical(body), 'REVOCATION_FEED_DIGEST_MISMATCH', 'RevocationFeed digest mismatch')
  const publicKey = options.signers[feed.signer_id]
  assertCondition(publicKey, 'UNTRUSTED_SIGNER', 'RevocationFeed signer is not trusted')
  assertCondition(verifyCanonical(REVOCATION_FEED_SIGNATURE_DOMAIN, { ...body, feed_digest }, signature, publicKey), 'REVOCATION_FEED_SIGNATURE_INVALID', 'RevocationFeed signature is invalid')
}

export class ReleaseRevocationLedger {
  readonly #signers: Readonly<Record<string, PublicKeyInput>>
  #head: ReleaseRevocationFeed | null = null
  #highWater = 0
  readonly #revoked = new Set<string>()

  constructor(options: { signers: Record<string, PublicKeyInput>, persistedHead?: ReleaseRevocationFeed, persistedRevokedDigests?: string[] }) {
    this.#signers = { ...options.signers }
    if (options.persistedHead) {
      this.#head = clone(options.persistedHead)
      this.#highWater = options.persistedHead.sequence
    }
    for (const digest of options.persistedRevokedDigests ?? []) this.#revoked.add(digest)
  }

  get highWater(): number { return this.#highWater }

  head(): ReleaseRevocationFeed | null { return snapshot(this.#head) }

  append(feed: ReleaseRevocationFeed, now: number): void {
    verifyReleaseRevocationFeed(feed, {
      signers: this.#signers,
      now,
      expectedPreviousDigest: this.#head?.feed_digest ?? '',
      expectedSequence: this.#highWater + 1,
    })
    if (this.#head) assertCondition(feed.issued_at >= this.#head.issued_at, 'REVOCATION_FEED_REGRESSION', 'RevocationFeed issue time regressed')
    for (const digest of feed.revoked_digests) hash(digest, 'revoked_digest')
    for (const digest of feed.revoked_digests) this.#revoked.add(digest)
    this.#head = clone(feed)
    this.#highWater = feed.sequence
  }

  status(candidateArtifactDigest: string, now: number): { sequence: number, fresh: boolean, candidate_revoked: boolean } {
    return snapshot({
      sequence: this.#highWater,
      fresh: this.#head !== null && now < this.#head.not_after,
      candidate_revoked: this.isRevoked(candidateArtifactDigest),
    })
  }

  isRevoked(digest: string): boolean { return this.#revoked.has(digest) }

  assertAllowed(digests: string[], now: number): void {
    assertCondition(this.#head && now < this.#head.not_after, 'REVOCATION_FEED_STALE', 'A fresh trusted RevocationFeed head is required')
    for (const digest of digests) assertCondition(!this.#revoked.has(digest), 'RELEASE_REVOKED', 'A revoked release, candidate or Known-Good cannot activate', { digest })
  }
}

export interface ReleaseActivation {
  schema_version: 'release-activation/v1'
  activation_id: string
  channel: ReleaseManifest['channel']
  manifest_digest: string
  release_counter: number
  device_id: string
  device_generation: number
  os: string
  arch: string
  activated_at: number
  sync_allowed: boolean
}

export interface DeviceTarget {
  device_id: string
  device_generation: number
  os: 'macos' | 'windows'
  arch: 'arm64' | 'x64'
}

export class ReleaseController {
  readonly #releaseSigners: Readonly<Record<string, PublicKeyInput>>
  readonly #evaluators: Readonly<Record<string, PublicKeyInput>>
  readonly #knownGoodPublicKey: PublicKeyInput
  readonly #revocations: ReleaseRevocationLedger
  readonly #now: () => number
  readonly #minimumSecurityEpoch: number
  readonly #counterHighWater = new Map<string, number>()

  constructor(options: {
    releaseSigners: Record<string, PublicKeyInput>
    evaluators: Record<string, PublicKeyInput>
    knownGoodPublicKey: PublicKeyInput
    revocations: ReleaseRevocationLedger
    now: () => number
    minimumSecurityEpoch?: number
  }) {
    this.#releaseSigners = { ...options.releaseSigners }
    this.#evaluators = { ...options.evaluators }
    this.#knownGoodPublicKey = options.knownGoodPublicKey
    this.#revocations = options.revocations
    this.#now = options.now
    this.#minimumSecurityEpoch = options.minimumSecurityEpoch ?? 1
  }

  #verifyCommon(input: {
    manifest: ReleaseManifest
    evaluation: ReleaseEvaluationReport
    platformEvidence: PlatformEvidence[]
    rolloutProof: RolloutProof
    registry: KnownGoodRegistry
  }): { now: number, manifestDigest: string } {
    const now = timestamp(this.#now(), 'now')
    verifyReleaseManifest(input.manifest, {
      signers: this.#releaseSigners,
      now,
      minimumSecurityEpoch: this.#minimumSecurityEpoch,
      releaseCounterHighWater: this.#counterHighWater.get(input.manifest.signer_id) ?? 0,
    })
    verifyReleaseEvaluationReport(input.evaluation, input.manifest, this.#evaluators)
    verifyPlatformEvidence(input.manifest, input.evaluation, input.platformEvidence)
    const current = input.registry.current()
    assertCondition(input.manifest.known_good_digest === current.known_good_digest, 'RELEASE_KNOWN_GOOD_MISMATCH', 'Release does not bind the active promoted Known-Good')
    assertCondition(input.manifest.rollback_known_good_digest === input.rolloutProof.previous_known_good_digest, 'RELEASE_ROLLBACK_POINT_MISMATCH', 'Release rollback point is not the previous Known-Good')
    verifyRolloutProof(input.rolloutProof, {
      candidateArtifactDigest: input.manifest.candidate_artifact_digest,
      currentKnownGoodDigest: current.known_good_digest,
      knownGoodPublicKey: this.#knownGoodPublicKey,
    })
    const manifestDigest = releaseManifestDigest(input.manifest)
    this.#revocations.assertAllowed([manifestDigest, input.manifest.candidate_artifact_digest, input.manifest.known_good_digest, input.manifest.rollback_known_good_digest], now)
    return { now, manifestDigest }
  }

  #commitActivation(manifest: ReleaseManifest, manifestDigest: string, device: DeviceTarget, now: number): ReleaseActivation {
    this.#counterHighWater.set(manifest.signer_id, manifest.release_counter)
    const activation: ReleaseActivation = {
      schema_version: 'release-activation/v1',
      activation_id: sha256Canonical({ manifest_digest: manifestDigest, device_id: device.device_id, device_generation: device.device_generation, counter: manifest.release_counter }),
      channel: manifest.channel,
      manifest_digest: manifestDigest,
      release_counter: manifest.release_counter,
      device_id: device.device_id,
      device_generation: device.device_generation,
      os: device.os,
      arch: device.arch,
      activated_at: now,
      sync_allowed: manifest.channel === 'DistributionRelease',
    }
    return snapshot(activation)
  }

  activateLocal(input: {
    manifest: ReleaseManifest
    evaluation: ReleaseEvaluationReport
    platformEvidence: PlatformEvidence[]
    rolloutProof: RolloutProof
    registry: KnownGoodRegistry
    device: DeviceTarget
    actualLoadedArtifactDigest: string
  }): ReleaseActivation {
    assertCondition(input.manifest.channel === 'LocalRelease', 'RELEASE_CHANNEL_MISMATCH', 'activateLocal requires LocalRelease')
    const { now, manifestDigest } = this.#verifyCommon(input)
    assertCondition(input.manifest.target.device_id === input.device.device_id, 'DEVICE_ID_MISMATCH', 'LocalRelease device_id mismatch')
    assertCondition(input.manifest.target.device_generation === input.device.device_generation, 'DEVICE_GENERATION_MISMATCH', 'LocalRelease device_generation mismatch')
    assertCondition(input.manifest.target.os === input.device.os && input.manifest.target.arch === input.device.arch, 'PLATFORM_TARGET_MISMATCH', 'LocalRelease OS/architecture mismatch')
    assertCondition(input.manifest.platform_targets[0].final_artifact_digest === input.actualLoadedArtifactDigest, 'LOADED_ARTIFACT_DIGEST_MISMATCH', 'Loaded bytes differ from the signed final artifact')
    return this.#commitActivation(input.manifest, manifestDigest, input.device, now)
  }

  activateDistribution(input: {
    manifest: ReleaseManifest
    evaluation: ReleaseEvaluationReport
    platformEvidence: PlatformEvidence[]
    localRolloutProof: RolloutProof
    registry: KnownGoodRegistry
    device: DeviceTarget
    actualLoadedArtifactDigest: string
  }): ReleaseActivation {
    assertCondition(input.manifest.channel === 'DistributionRelease', 'RELEASE_CHANNEL_MISMATCH', 'activateDistribution requires DistributionRelease')
    const { now, manifestDigest } = this.#verifyCommon({ ...input, rolloutProof: input.localRolloutProof })
    const target = input.manifest.platform_targets.find(platform => platform.os === input.device.os && platform.arch === input.device.arch)
    assertCondition(target, 'PLATFORM_TARGET_MISMATCH', 'No signed final artifact exists for this OS/architecture')
    assertCondition(target.final_artifact_digest === input.actualLoadedArtifactDigest, 'LOADED_ARTIFACT_DIGEST_MISMATCH', 'Loaded bytes differ from the platform final artifact')
    return this.#commitActivation(input.manifest, manifestDigest, input.device, now)
  }

  encodeSyncEnvelope(input: { manifest: ReleaseManifest, activation: ReleaseActivation, rolloutProof: RolloutProof }): { format: 'SyncEnvelope', payload: unknown } {
    assertCondition(input.manifest.channel === 'DistributionRelease' && input.activation.channel === 'DistributionRelease' && input.activation.sync_allowed, 'LOCAL_RELEASE_SYNC_FORBIDDEN', 'LocalRelease manifests, artifacts, rollout proofs and activation records can never enter SyncEnvelope')
    assertCondition(input.activation.manifest_digest === releaseManifestDigest(input.manifest), 'SYNC_RELEASE_BINDING_MISMATCH', 'Sync activation and manifest differ')
    verifyReleaseManifest(input.manifest, { signers: this.#releaseSigners, now: this.#now(), minimumSecurityEpoch: this.#minimumSecurityEpoch, releaseCounterHighWater: 0 })
    verifyRolloutProof(input.rolloutProof, { candidateArtifactDigest: input.manifest.candidate_artifact_digest, currentKnownGoodDigest: input.manifest.known_good_digest, knownGoodPublicKey: this.#knownGoodPublicKey })
    return snapshot({ format: 'SyncEnvelope' as const, payload: { distribution_release: input.manifest, activation: input.activation, rollout_proof: input.rolloutProof } })
  }
}
