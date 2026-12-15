/** Stable, JSON-only disaster-recovery contracts. No plaintext keys are part of these objects. */
export const BACKUP_MANIFEST_FORMAT = 'VaultDisasterRecoveryBackup' as const
export const BACKUP_MANIFEST_SCHEMA_VERSION = 1 as const

export type Sha256 = string

export interface DatabaseVersion {
  schemaVersion: number
  applicationId: number
  schemaCookie: number
  objectHash: Sha256
}

export interface AuthoritySnapshot {
  id: 'context' | 'knowledge' | 'legacy' | string
  role: 'authoritative'
  path: string
  restorePath: string
  schemaVersion: number
  applicationId: number
  schemaCookie: number
  bytes: number
  objectHash: Sha256
  encryptedHash: Sha256
  snapshot: {
    method: 'sqlite-online-backup'
    integrity: { ok: boolean; integrity: string; foreignKeyViolations: number }
  }
}

export interface DerivedIndexDescriptor {
  id: string
  role: 'derived-index'
  path?: string
  restorePath?: string
  rebuildable: true
  authoritative: false
  included: false
  generation: unknown
  rebuildFrom: string[]
}

export interface ObjectManifestEntry {
  id: string
  kind: 'sqlite' | 'sync-state' | 'cas' | string
  authorityId?: string
  hash: Sha256
  bytes: number
  encryptedHash: Sha256
  encryptedBytes: number
  scopeId: string
  securityEpoch: number
  algorithm: 'aes-256-gcm'
  restorePath?: string
}

export interface ObjectManifest {
  format: 'ObjectManifest'
  schemaVersion: 1
  backupId: string
  objects: ObjectManifestEntry[]
  manifestHash: Sha256
}

export interface LedgerEntry {
  sequence: number
  previousHash: Sha256
  hash: Sha256
  record: unknown
}

export interface LedgerSegment {
  index: number
  startSequence: number
  endSequence: number
  previousHash: Sha256
  entryHashes: Sha256[]
  hash: Sha256
}

export interface RevocationLedger {
  format: 'RevocationLedger'
  schemaVersion: 1
  entries: LedgerEntry[]
  checkpoint: number
  head: number
  coverage: { start: 0; end: number }
  segments: LedgerSegment[]
  tombstoneHighWaterMark: number
}

export interface BackupManifest {
  format: typeof BACKUP_MANIFEST_FORMAT
  manifestType: 'BackupManifest'
  schemaVersion: typeof BACKUP_MANIFEST_SCHEMA_VERSION
  backupId: string
  createdAt: number
  committedAt: number
  committed: true
  consistency: {
    fenced: boolean
    writerFence: null | Record<string, string | number>
    snapshotMethod: 'sqlite-online-backup'
    commitPoint: string
  }
  authorities: AuthoritySnapshot[]
  databaseVersions: Record<string, DatabaseVersion>
  derived: DerivedIndexDescriptor[]
  derivedIndexGenerations: Record<string, unknown>
  objectManifest: ObjectManifest
  objectManifestHash: Sha256
  syncState: {
    objectId: 'sync-state'
    objectHash: Sha256
    schemaVersion: number
    status: string
    cursor: unknown
    cursors: unknown
  }
  syncCursor: unknown
  ledgerCheckpoint: number
  ledgerCoverage: RevocationLedger['coverage']
  ledgerSegments: LedgerSegment[]
  ledgerHash: Sha256
  revocationLedger: RevocationLedger
  tombstoneHighWaterMark: number
  keyWrappings: Array<{ scopeId: string; securityEpoch: number; recoveryPackage: string }>
  recoveryPrerequisites: {
    required: string[]
    syncStateObjectHash: Sha256
    identityRecovery: string
    retrievalAuthorities: string[]
    machinePathMapping: boolean
  }
  recoveryPackage: { format: 'RecoveryPackage'; fileName: string; directory: string; contentHash: Sha256 }
}

export interface RecoveryPackage {
  format: 'RecoveryPackage'
  schemaVersion: 1
  backupId: string
  backupManifestHash: Sha256
  objectManifestHash: Sha256
  ledgerCheckpoint: number
  ledgerCoverage: RevocationLedger['coverage']
  ledgerSegments: LedgerSegment[]
  ledgerHash: Sha256
  revocationLedger: RevocationLedger
  tombstoneHighWaterMark: number
  syncCursor: unknown
  derivedIndexGenerations: Record<string, unknown>
  keyWrappings: {
    format: 'BackupKeyWrappings'
    schemaVersion: 1
    kdf: { name: 'scrypt'; N: number; r: number; p: number; keyLength: number; salt: string }
    scopes: Array<{ scopeId: string; securityEpoch: number; wrappedKek: string; wrappedDek: string }>
  }
  identityRecovery: {
    algorithm: 'aes-256-gcm'
    scopeId: string
    securityEpoch: number
    hash: Sha256
    ciphertext: string
  }
  objectRestorePaths: Record<string, string>
  restoreLayout: Record<'context' | 'knowledge' | 'legacy' | 'syncState' | 'revocationLedger' | 'derivedIndexes' | 'identity', string>
  manifestSummary: {
    backupId: string
    createdAt: number
    manifestHash: Sha256
    authorities: Record<string, Sha256>
    objectManifestHash: Sha256
    syncCursor: unknown
  }
}

export interface VaultDisasterRecoveryBackup {
  format: typeof BACKUP_MANIFEST_FORMAT
  committed: true
  backupId: string
  createdAt: number
  manifest: BackupManifest
  recoveryPackage: RecoveryPackage
  objectManifest: ObjectManifest
  manifestHash: Sha256
  manifestPath: string
  objectManifestPath: string
  recoveryPackagePath: string
  /** Returned once to the caller; never serialized into BackupManifest or RecoveryPackage. */
  recoverySecret: string
  generatedRecoverySecret: boolean
}
