import type {
  DeviceKeyPair,
  DevicePublicKeys,
  DeviceRoster,
  DeviceStatus,
  RootKeyPair,
  ScopeKeyMaterial,
} from '../e2ee.ts'

export type DeviceRole = 'reader' | 'writer' | 'admin'
export type VersionVector = Record<string, number>

export interface ManagedDeviceInput {
  device: DevicePublicKeys
  deviceGeneration: number
  role?: DeviceRole
  status?: DeviceStatus
}

export interface DeviceRoleBinding {
  deviceId: string
  deviceGeneration: number
  role: DeviceRole
}

export interface SignedDeviceRoster {
  format: 'MultiDeviceRoster'
  schemaVersion: 1
  roster: DeviceRoster
  roles: DeviceRoleBinding[]
  rosterDigest: string
  signature: string
}

export type LedgerAction = 'enroll' | 'revoke' | 'demote' | 'promote' | 'generation'

export interface RevocationLedgerEntry {
  format: 'RevocationLedgerEntry'
  schemaVersion: 1
  vaultId: string
  sequence: number
  previousDigest: string
  deviceId: string
  fromGeneration: number | null
  toGeneration: number
  action: LedgerAction
  role: DeviceRole
  rosterEpoch: number
  revocationCounter: number
  recordedAt: number
  digest: string
}

export interface RevocationLedgerHead {
  format: 'RevocationLedgerHead'
  schemaVersion: 1
  vaultId: string
  sequence: number
  previousDigest: string
  digest: string
  rosterEpoch: number
  revocationCounter: number
  issuedAt: number
  headDigest: string
  signature: string
}

export interface SyncRecord {
  format: 'SyncRecord'
  schemaVersion: 1
  vaultId: string
  deviceId: string
  deviceGeneration: number
  sequence: number
  previousDigest: string
  eventId: string
  payload: unknown
  versionVector: VersionVector
  rosterEpoch: number
  revocationCounter: number
  recordedAt: number
  digest: string
  signature: string
}

export interface SyncHead {
  format: 'SyncHead'
  schemaVersion: 1
  vaultId: string
  deviceId: string
  deviceGeneration: number
  sequence: number
  previousDigest: string
  digest: string
  eventId: string | null
  versionVector: VersionVector
  rosterEpoch: number
  revocationCounter: number
  issuedAt: number
  headDigest: string
  signature: string
}

export interface SyncCursor {
  format: 'SyncCursor'
  schemaVersion: 1
  versionVector: VersionVector
  retentionEpoch: number
  rosterEpoch: number
  revocationCounter: number
}

export interface RecoveryChallenge {
  format: 'RecoveryChallenge'
  schemaVersion: 1
  vaultId: string
  deviceId: string
  newDeviceGeneration: number
  challengeId: string
  nonce: string
  issuedAt: number
  notAfter: number
  digest: string
  signature: string
}

export interface ChallengeAuthentication {
  challenge: RecoveryChallenge
  deviceId: string
  deviceGeneration: number
}

export interface SyncBatch {
  format: 'SyncBatch'
  schemaVersion: 1
  mode: 'incremental' | 'full'
  records: SyncRecord[]
  heads: SyncHead[]
  cursor: SyncCursor
  complete: boolean
  coverage: { from: VersionVector, to: VersionVector }
}

export interface TrustBundle {
  roster: SignedDeviceRoster
  rosterHistory: SignedDeviceRoster[]
  ledgerEntries: RevocationLedgerEntry[]
  ledgerHead: RevocationLedgerHead
}

export interface RecoveryBundle extends TrustBundle {
  format: 'RecoveryBundle'
  schemaVersion: 1
  challengeId: string
  records: SyncRecord[]
  heads: SyncHead[]
}

export interface DeviceIdentity {
  vaultId: string
  device: DeviceKeyPair
  deviceGeneration: number
  rootPublicKey: string
}

export interface RelayCryptoContext {
  scopeKey: ScopeKeyMaterial
  device: DeviceKeyPair
  deviceGeneration: number
  roster: DeviceRoster
  rootPublicKey: string
  now?: number
}

export interface AuthorityContext {
  root: RootKeyPair
  vaultId: string
  scope: string
}

export const MULTI_DEVICE_DISCLOSURES = Object.freeze([
  'Direct and relay observers can still see source/destination IP addresses.',
  'Connection timing, ordering, delivery latency, retry cadence and availability remain visible.',
  'Length buckets and batching hide exact plaintext sizes, but reveal approximate ciphertext volume and traffic totals.',
  'Rotating route IDs reduce cross-session correlation; they do not provide anonymity against a global network observer.',
  'A direct witness proves receipt of a nonce, not application-level semantic correctness.',
])
