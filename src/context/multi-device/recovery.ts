import { MultiDeviceChain, verifyRecoveryBundle } from './chain.ts'
import { fail } from './crypto.ts'
import { verifyRecoveryChallenge } from './protocol.ts'
import type {
  ChallengeAuthentication,
  DeviceIdentity,
  RecoveryBundle,
  RevocationLedgerEntry,
  RevocationLedgerHead,
  SignedDeviceRoster,
  SyncRecord,
  VersionVector,
} from './types.ts'

interface RecoveryOptions extends DeviceIdentity {
  previousDeviceGeneration: number
  roster: SignedDeviceRoster
  rosterHistory: SignedDeviceRoster[]
  ledgerEntries: RevocationLedgerEntry[]
  ledgerHead: RevocationLedgerHead
  expectedNonce?: string
  minimumLedgerSequence?: number
  minimumRevocationCounter?: number
  now?: () => number
}

/** A recovered generation is read-only until a fresh challenge and complete signed coverage unlock it. */
export class RecoverySession {
  readonly chain: MultiDeviceChain
  readonly previousDeviceGeneration: number
  readonly expectedNonce?: string
  readonly minimumLedgerSequence?: number
  readonly minimumRevocationCounter?: number
  verified = false
  coverage: VersionVector = {}

  constructor(options: RecoveryOptions) {
    if (options.deviceGeneration <= options.previousDeviceGeneration) fail('DEVICE_GENERATION_NOT_ADVANCED')
    this.previousDeviceGeneration = options.previousDeviceGeneration
    this.expectedNonce = options.expectedNonce
    this.minimumLedgerSequence = options.minimumLedgerSequence
    this.minimumRevocationCounter = options.minimumRevocationCounter
    this.chain = new MultiDeviceChain(options)
  }

  get mode(): 'read-only' | 'ready' {
    return this.verified && this.chain.canWrite() ? 'ready' : 'read-only'
  }

  get status() {
    return {
      mode: this.mode,
      verified: this.verified,
      deviceId: this.chain.device.deviceId,
      previousDeviceGeneration: this.previousDeviceGeneration,
      deviceGeneration: this.chain.deviceGeneration,
      coverage: { ...this.coverage },
    }
  }

  records(): SyncRecord[] {
    return this.chain.allRecords
  }

  unlock(bundle: RecoveryBundle, authentication: ChallengeAuthentication): VersionVector {
    if (this.verified) fail('RECOVERY_ALREADY_VERIFIED')
    const challenge = verifyRecoveryChallenge(authentication.challenge, {
      rootPublicKey: this.chain.rootPublicKey,
      expectedVaultId: this.chain.vaultId,
      expectedDeviceId: this.chain.device.deviceId,
      expectedGeneration: this.chain.deviceGeneration,
      expectedNonce: this.expectedNonce,
      now: this.chain.now(),
    })
    if (authentication.deviceId !== this.chain.device.deviceId || authentication.deviceGeneration !== this.chain.deviceGeneration) fail('REAUTH_BINDING_MISMATCH')
    const verified = verifyRecoveryBundle(bundle, {
      rootPublicKey: this.chain.rootPublicKey,
      expectedVaultId: this.chain.vaultId,
      now: this.chain.now(),
      minimumLedgerSequence: this.minimumLedgerSequence,
      minimumRevocationCounter: this.minimumRevocationCounter,
    })
    if (verified.bundle.challengeId !== challenge.challengeId) fail('REAUTH_BINDING_MISMATCH')
    this.coverage = this.chain.importRecoveryBundle(bundle, {
      ...authentication,
      challenge,
    })
    this.verified = true
    return this.coverage
  }

  append(payload: unknown) {
    if (!this.verified) fail('RECOVERY_READ_ONLY')
    if (!this.chain.canWrite()) fail('DEVICE_READ_ONLY')
    return this.chain.append(payload)
  }
}
