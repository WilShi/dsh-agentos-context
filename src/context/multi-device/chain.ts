import { canonical, cloneJson, deepFreeze, fail, integer, isPlainObject, sha256 } from './crypto.ts'
import {
  createSyncHead,
  createSyncRecord,
  mergeVersionVectors,
  normalizeVersionVector,
  verifyRecoveryChallenge,
  verifySyncHead,
  verifySyncRecord,
} from './protocol.ts'
import {
  deviceKey,
  roleFor,
  verifyRevocationLedger,
  verifyRosterHistory,
  verifySignedDeviceRoster,
} from './roster.ts'
import type {
  ChallengeAuthentication,
  DeviceIdentity,
  RecoveryBundle,
  RevocationLedgerEntry,
  RevocationLedgerHead,
  SignedDeviceRoster,
  SyncBatch,
  SyncCursor,
  SyncHead,
  SyncRecord,
  TrustBundle,
  VersionVector,
} from './types.ts'

interface ChainOptions extends DeviceIdentity {
  roster: SignedDeviceRoster
  rosterHistory?: SignedDeviceRoster[]
  ledgerEntries?: RevocationLedgerEntry[]
  ledgerHead?: RevocationLedgerHead
  now?: () => number
}

interface ChangeOptions {
  full?: boolean
  limit?: number
  reauthentication?: ChallengeAuthentication
}

interface ChainSnapshot {
  recordsByOrigin: Map<string, SyncRecord[]>
  heads: Map<string, SyncHead>
  versionVector: VersionVector
  roster: SignedDeviceRoster
  rosterHistory: SignedDeviceRoster[]
  ledgerEntries: RevocationLedgerEntry[]
  ledgerHead: RevocationLedgerHead | null
}

function emptyVectorFor(keys: Iterable<string>): VersionVector {
  return Object.fromEntries([...keys].sort().map(key => [key, 0]))
}

function cursor(input: SyncCursor | null | undefined, fallback: SyncCursor): SyncCursor {
  if (input === null || input === undefined) return cloneJson(fallback)
  if (!isPlainObject(input) || input.format !== 'SyncCursor' || input.schemaVersion !== 1) fail('INVALID_SYNC_CURSOR')
  integer(input.retentionEpoch, 'cursor.retentionEpoch')
  integer(input.rosterEpoch, 'cursor.rosterEpoch')
  integer(input.revocationCounter, 'cursor.revocationCounter')
  return {
    format: 'SyncCursor',
    schemaVersion: 1,
    versionVector: normalizeVersionVector(input.versionVector),
    retentionEpoch: input.retentionEpoch,
    rosterEpoch: input.rosterEpoch,
    revocationCounter: input.revocationCounter,
  }
}

function sortedRecords(records: Iterable<SyncRecord>): SyncRecord[] {
  return [...records].sort((a, b) =>
    deviceKey(a.deviceId, a.deviceGeneration).localeCompare(deviceKey(b.deviceId, b.deviceGeneration)) || a.sequence - b.sequence,
  )
}

function rosterAt(history: SignedDeviceRoster[], epoch: number): SignedDeviceRoster {
  const roster = history.find(candidate => candidate.roster.rosterEpoch === epoch)
  if (!roster) fail('UNKNOWN_ROSTER_EPOCH', { field: String(epoch) })
  return roster
}

/** Validate complete signed coverage without trusting causal version-vector claims. */
export function verifyContinuousCoverage(
  recordsInput: unknown,
  headsInput: unknown,
  rosterHistory: SignedDeviceRoster[],
): VersionVector {
  const records = cloneJson(recordsInput) as SyncRecord[]
  const heads = cloneJson(headsInput) as SyncHead[]
  if (!Array.isArray(records) || !Array.isArray(heads)) fail('INVALID_RECOVERY_BUNDLE')
  const grouped = new Map<string, SyncRecord[]>()
  const eventDigests = new Map<string, string>()
  for (const record of records) {
    const key = deviceKey(record.deviceId, record.deviceGeneration)
    const previousEvent = eventDigests.get(record.eventId)
    if (previousEvent !== undefined) {
      if (previousEvent !== record.digest) fail('EVENT_REPLAY')
      fail('REPLAY_REJECTED')
    }
    eventDigests.set(record.eventId, record.digest)
    const verified = verifySyncRecord(record, rosterAt(rosterHistory, record.rosterEpoch))
    const group = grouped.get(key) ?? []
    group.push(verified)
    grouped.set(key, group)
  }
  const coverage: VersionVector = {}
  for (const [key, group] of grouped) {
    group.sort((a, b) => a.sequence - b.sequence)
    let previousDigest = '0'.repeat(64)
    group.forEach((record, index) => {
      if (record.sequence !== index + 1) fail('CHAIN_COVERAGE_GAP', { field: key + ':' + (index + 1) })
      if (record.previousDigest !== previousDigest) fail('PREDECESSOR_DIGEST_MISMATCH', { field: key })
      previousDigest = record.digest
    })
    coverage[key] = group.length
  }
  const coveredHeads = new Set<string>()
  for (const head of heads) {
    const key = deviceKey(head.deviceId, head.deviceGeneration)
    if (coveredHeads.has(key)) fail('DUPLICATE_SYNC_HEAD', { field: key })
    coveredHeads.add(key)
    const group = grouped.get(key) ?? []
    const latest = group.at(-1) ?? null
    verifySyncHead(head, rosterAt(rosterHistory, head.rosterEpoch), latest)
    if (head.sequence !== group.length) fail('HEAD_COVERAGE_GAP', { field: key })
    coverage[key] = group.length
  }
  for (const key of grouped.keys()) if (!coveredHeads.has(key)) fail('SIGNED_HEAD_REQUIRED', { field: key })
  return Object.fromEntries(Object.entries(coverage).sort(([a], [b]) => a.localeCompare(b)))
}

export function verifyRecoveryBundle(input: unknown, options: {
  rootPublicKey: string
  expectedVaultId: string
  now: number
  minimumLedgerSequence?: number
  minimumRevocationCounter?: number
}): { bundle: RecoveryBundle, history: SignedDeviceRoster[], coverage: VersionVector } {
  const bundle = cloneJson(input) as RecoveryBundle
  if (!bundle || bundle.format !== 'RecoveryBundle' || bundle.schemaVersion !== 1 || !bundle.challengeId) fail('INVALID_RECOVERY_BUNDLE')
  const history = verifyRosterHistory(bundle.rosterHistory, {
    rootPublicKey: options.rootPublicKey,
    expectedVaultId: options.expectedVaultId,
    now: options.now,
  })
  const current = history.at(-1)!
  if (canonical(current) !== canonical(bundle.roster)) fail('ROSTER_HISTORY_HEAD_MISMATCH')
  verifySignedDeviceRoster(current, {
    rootPublicKey: options.rootPublicKey,
    expectedVaultId: options.expectedVaultId,
    now: options.now,
    minimumRevocationCounter: options.minimumRevocationCounter,
  })
  const { head } = verifyRevocationLedger(bundle.ledgerEntries, bundle.ledgerHead, {
    rootPublicKey: options.rootPublicKey,
    expectedVaultId: options.expectedVaultId,
    minimumSequence: options.minimumLedgerSequence,
    minimumRevocationCounter: options.minimumRevocationCounter,
  })
  if (head.rosterEpoch !== current.roster.rosterEpoch || head.revocationCounter !== current.roster.revocationCounter) fail('TRUST_HEAD_MISMATCH')
  const coverage = verifyContinuousCoverage(bundle.records, bundle.heads, history)
  return { bundle, history, coverage }
}

export class MultiDeviceChain {
  readonly vaultId: string
  readonly device: DeviceIdentity['device']
  readonly deviceGeneration: number
  readonly rootPublicKey: string
  readonly now: () => number
  roster: SignedDeviceRoster
  rosterHistory: SignedDeviceRoster[]
  ledgerEntries: RevocationLedgerEntry[]
  ledgerHead: RevocationLedgerHead | null
  recordsByOrigin = new Map<string, SyncRecord[]>()
  heads = new Map<string, SyncHead>()
  versionVector: VersionVector = {}
  retentionEpoch = 0
  readonly availableFrom = new Map<string, number>()
  readonly usedChallenges = new Set<string>()

  constructor(options: ChainOptions) {
    this.vaultId = options.vaultId
    this.device = options.device
    this.deviceGeneration = integer(options.deviceGeneration, 'deviceGeneration', 1)
    this.rootPublicKey = options.rootPublicKey
    this.now = options.now ?? Date.now
    this.roster = verifySignedDeviceRoster(options.roster, {
      rootPublicKey: this.rootPublicKey,
      expectedVaultId: this.vaultId,
      now: this.now(),
    })
    this.rosterHistory = options.rosterHistory
      ? verifyRosterHistory(options.rosterHistory, { rootPublicKey: this.rootPublicKey, expectedVaultId: this.vaultId, now: this.now() })
      : [this.roster]
    if (canonical(this.rosterHistory.at(-1)) !== canonical(this.roster)) fail('ROSTER_HISTORY_HEAD_MISMATCH')
    this.ledgerEntries = cloneJson(options.ledgerEntries ?? [])
    if (options.ledgerHead) {
      const verified = verifyRevocationLedger(this.ledgerEntries, options.ledgerHead, {
        rootPublicKey: this.rootPublicKey,
        expectedVaultId: this.vaultId,
      })
      this.ledgerEntries = verified.entries
      this.ledgerHead = verified.head
      if (verified.head.rosterEpoch !== this.roster.roster.rosterEpoch || verified.head.revocationCounter !== this.roster.roster.revocationCounter) fail('TRUST_HEAD_MISMATCH')
    } else {
      if (this.ledgerEntries.length) fail('REVOCATION_LEDGER_HEAD_REQUIRED')
      this.ledgerHead = null
    }
    this.#refreshOwnHead()
  }

  get ownKey(): string {
    return deviceKey(this.device.deviceId, this.deviceGeneration)
  }

  get ownRecords(): SyncRecord[] {
    return this.recordsByOrigin.get(this.ownKey) ?? []
  }

  get allRecords(): SyncRecord[] {
    return sortedRecords([...this.recordsByOrigin.values()].flat())
  }

  get currentHeads(): SyncHead[] {
    this.#refreshOwnHead()
    const result = new Map(this.heads)
    result.set(this.ownKey, this.heads.get(this.ownKey)!)
    for (const key of this.recordsByOrigin.keys()) {
      if (!result.has(key)) fail('SIGNED_HEAD_REQUIRED', { field: key })
    }
    return [...result.values()].sort((a, b) => deviceKey(a.deviceId, a.deviceGeneration).localeCompare(deviceKey(b.deviceId, b.deviceGeneration)))
  }

  #refreshOwnHead(): void {
    const existing = this.heads.get(this.ownKey)
    const head = createSyncHead({
      record: this.ownRecords.at(-1) ?? null,
      device: this.device,
      deviceGeneration: this.deviceGeneration,
      roster: this.roster,
      issuedAt: Math.max(this.now(), (existing?.issuedAt ?? -1) + 1),
    })
    this.heads.set(this.ownKey, head)
  }

  #snapshot(): ChainSnapshot {
    return {
      recordsByOrigin: new Map([...this.recordsByOrigin].map(([key, records]) => [key, [...records]])),
      heads: new Map(this.heads),
      versionVector: { ...this.versionVector },
      roster: this.roster,
      rosterHistory: [...this.rosterHistory],
      ledgerEntries: [...this.ledgerEntries],
      ledgerHead: this.ledgerHead,
    }
  }

  #restore(snapshot: ChainSnapshot): void {
    this.recordsByOrigin = snapshot.recordsByOrigin
    this.heads = snapshot.heads
    this.versionVector = snapshot.versionVector
    this.roster = snapshot.roster
    this.rosterHistory = snapshot.rosterHistory
    this.ledgerEntries = snapshot.ledgerEntries
    this.ledgerHead = snapshot.ledgerHead
  }

  append(payload: unknown): { record: SyncRecord, head: SyncHead } {
    const snapshot = this.#snapshot()
    try {
      const sequence = this.ownRecords.length + 1
      const previous = this.ownRecords.at(-1)
      const vector = mergeVersionVectors(this.versionVector, { [this.ownKey]: sequence })
      const record = createSyncRecord({
        vaultId: this.vaultId,
        device: this.device,
        deviceGeneration: this.deviceGeneration,
        sequence,
        previousDigest: previous?.digest ?? '0'.repeat(64),
        payload,
        versionVector: vector,
        roster: this.roster,
        recordedAt: Math.max(this.now(), (previous?.recordedAt ?? -1) + 1),
      })
      this.#commit(record)
      this.#refreshOwnHead()
      return { record, head: this.heads.get(this.ownKey)! }
    } catch (error) {
      this.#restore(snapshot)
      throw error
    }
  }

  #commit(record: SyncRecord): void {
    const key = deviceKey(record.deviceId, record.deviceGeneration)
    const records = this.recordsByOrigin.get(key) ?? []
    records.push(record)
    this.recordsByOrigin.set(key, records)
    this.versionVector = mergeVersionVectors(this.versionVector, { [key]: record.sequence })
  }

  #acceptRecord(input: unknown, historical: boolean): SyncRecord {
    const candidate = cloneJson(input) as SyncRecord
    const key = deviceKey(candidate.deviceId, candidate.deviceGeneration)
    const currentEpoch = this.roster.roster.rosterEpoch
    const currentCounter = this.roster.roster.revocationCounter
    if (!historical && candidate.rosterEpoch !== currentEpoch) fail(candidate.rosterEpoch < currentEpoch ? 'ROSTER_ROLLBACK' : 'ROSTER_FROM_FUTURE')
    if (!historical && candidate.revocationCounter < currentCounter) fail('REVOCATION_ROLLBACK')
    const record = verifySyncRecord(candidate, rosterAt(this.rosterHistory, candidate.rosterEpoch))
    const records = this.recordsByOrigin.get(key) ?? []
    const latest = records.at(-1)
    if (latest && record.sequence <= latest.sequence) {
      const occupied = records[record.sequence - 1]
      if (occupied && occupied.digest !== record.digest) fail('FORK_DETECTED', { field: key + ':' + record.sequence })
      if (occupied && occupied.sequence === record.sequence) fail('REPLAY_REJECTED', { field: record.eventId })
      fail('SEQUENCE_ROLLBACK', { field: key + ':' + record.sequence })
    }
    if (record.sequence !== records.length + 1) fail('SEQUENCE_GAP', { retryable: true, field: key + ':' + record.sequence })
    if (record.previousDigest !== (latest?.digest ?? '0'.repeat(64))) fail('PREDECESSOR_DIGEST_MISMATCH', { field: key })
    for (const group of this.recordsByOrigin.values()) {
      const collision = group.find(existing => existing.eventId === record.eventId)
      if (collision) fail(collision.digest === record.digest ? 'REPLAY_REJECTED' : 'EVENT_REPLAY', { field: record.eventId })
    }
    this.#commit(record)
    return record
  }

  #acceptHead(input: unknown): SyncHead {
    const candidate = cloneJson(input) as SyncHead
    const key = deviceKey(candidate.deviceId, candidate.deviceGeneration)
    const records = this.recordsByOrigin.get(key) ?? []
    if (candidate.sequence > records.length) fail('HEAD_COVERAGE_GAP', { retryable: true, field: key })
    const record = candidate.sequence === 0 ? null : records[candidate.sequence - 1]
    const head = verifySyncHead(candidate, rosterAt(this.rosterHistory, candidate.rosterEpoch), record)
    const previous = this.heads.get(key)
    if (previous) {
      if (head.sequence < previous.sequence) fail('HEAD_ROLLBACK', { field: key })
      if (head.sequence === previous.sequence && head.digest !== previous.digest) fail('FORK_DETECTED', { field: key })
      if (head.sequence === previous.sequence && head.issuedAt < previous.issuedAt) fail('HEAD_ROLLBACK', { field: key })
    }
    this.heads.set(key, head)
    return head
  }

  ingest(batch: SyncBatch | SyncRecord[] | { records: SyncRecord[], heads?: SyncHead[], mode?: 'full' | 'incremental', complete?: boolean }): { accepted: number, cursor: SyncCursor } {
    const snapshot = this.#snapshot()
    try {
      const normalized = Array.isArray(batch) ? { records: batch, heads: [], mode: 'incremental' as const, complete: false } : batch
      const historical = normalized.mode === 'full'
      const records = sortedRecords(normalized.records)
      for (const record of records) this.#acceptRecord(record, historical)
      if (normalized.complete !== false) for (const head of normalized.heads ?? []) this.#acceptHead(head)
      this.#refreshOwnHead()
      return { accepted: records.length, cursor: this.getCursor() }
    } catch (error) {
      this.#restore(snapshot)
      throw error
    }
  }

  getCursor(): SyncCursor {
    return deepFreeze({
      format: 'SyncCursor',
      schemaVersion: 1,
      versionVector: normalizeVersionVector(this.versionVector),
      retentionEpoch: this.retentionEpoch,
      rosterEpoch: this.roster.roster.rosterEpoch,
      revocationCounter: this.roster.roster.revocationCounter,
    })
  }

  #authenticate(authentication: ChallengeAuthentication): void {
    const challenge = verifyRecoveryChallenge(authentication.challenge, {
      rootPublicKey: this.rootPublicKey,
      expectedVaultId: this.vaultId,
      expectedDeviceId: authentication.deviceId,
      expectedGeneration: authentication.deviceGeneration,
      now: this.now(),
    })
    if (this.usedChallenges.has(challenge.challengeId)) fail('CHALLENGE_REPLAY')
    this.usedChallenges.add(challenge.challengeId)
  }

  changes(cursorInput?: SyncCursor | null, options: ChangeOptions = {}): SyncBatch {
    const current = this.getCursor()
    const position = cursor(cursorInput, { ...current, versionVector: {} })
    if (position.rosterEpoch > current.rosterEpoch || position.revocationCounter > current.revocationCounter) fail('CURSOR_FROM_FUTURE')
    let stale = position.retentionEpoch < this.retentionEpoch
    for (const [key, firstAvailable] of this.availableFrom) {
      if ((position.versionVector[key] ?? 0) < firstAvailable - 1) stale = true
    }
    const requiresFull = stale || options.full === true
    if (requiresFull && !options.reauthentication) {
      fail('CURSOR_REAUTH_REQUIRED', {
        retryable: true,
        details: { resyncRequired: 'full', reauthenticationRequired: true, staleCursor: stale },
      })
    }
    if (options.reauthentication) this.#authenticate(options.reauthentication)
    const selected = requiresFull
      ? this.allRecords
      : this.allRecords.filter(record => record.sequence > (position.versionVector[deviceKey(record.deviceId, record.deviceGeneration)] ?? 0))
    const limit = integer(options.limit ?? 1000, 'limit', 1)
    const delivered = selected.slice(0, limit)
    const complete = requiresFull || delivered.length === selected.length
    const nextVector = requiresFull ? {} : { ...position.versionVector }
    for (const record of delivered) nextVector[deviceKey(record.deviceId, record.deviceGeneration)] = record.sequence
    const heads = complete ? this.currentHeads : []
    const nextCursor: SyncCursor = {
      format: 'SyncCursor',
      schemaVersion: 1,
      versionVector: normalizeVersionVector(nextVector),
      retentionEpoch: this.retentionEpoch,
      rosterEpoch: this.roster.roster.rosterEpoch,
      revocationCounter: this.roster.roster.revocationCounter,
    }
    return deepFreeze({
      format: 'SyncBatch',
      schemaVersion: 1,
      mode: requiresFull ? 'full' : 'incremental',
      records: delivered,
      heads,
      cursor: nextCursor,
      complete,
      coverage: {
        from: requiresFull ? emptyVectorFor(this.recordsByOrigin.keys()) : position.versionVector,
        to: nextCursor.versionVector,
      },
    })
  }

  markRetentionFloor(deviceId: string, generation: number, firstAvailableSequence: number): void {
    const key = deviceKey(deviceId, generation)
    integer(firstAvailableSequence, 'firstAvailableSequence', 1)
    if (firstAvailableSequence > (this.recordsByOrigin.get(key)?.length ?? 0) + 1) fail('RETENTION_AHEAD_OF_CHAIN')
    this.availableFrom.set(key, firstAvailableSequence)
    this.retentionEpoch++
  }

  adoptTrust(bundle: TrustBundle): void {
    const snapshot = this.#snapshot()
    try {
      const history = verifyRosterHistory(bundle.rosterHistory, {
        rootPublicKey: this.rootPublicKey,
        expectedVaultId: this.vaultId,
        now: this.now(),
      })
      const current = history.at(-1)!
      if (canonical(current) !== canonical(bundle.roster)) fail('ROSTER_HISTORY_HEAD_MISMATCH')
      if (current.roster.rosterEpoch < this.roster.roster.rosterEpoch || current.roster.revocationCounter < this.roster.roster.revocationCounter) fail('TRUST_ROLLBACK')
      const ledger = verifyRevocationLedger(bundle.ledgerEntries, bundle.ledgerHead, {
        rootPublicKey: this.rootPublicKey,
        expectedVaultId: this.vaultId,
        minimumSequence: this.ledgerHead?.sequence,
        minimumRevocationCounter: this.roster.roster.revocationCounter,
      })
      if (ledger.head.rosterEpoch !== current.roster.rosterEpoch || ledger.head.revocationCounter !== current.roster.revocationCounter) fail('TRUST_HEAD_MISMATCH')
      this.roster = current
      this.rosterHistory = history
      this.ledgerEntries = ledger.entries
      this.ledgerHead = ledger.head
      this.#refreshOwnHead()
    } catch (error) {
      this.#restore(snapshot)
      throw error
    }
  }

  trustBundle(): TrustBundle {
    if (!this.ledgerHead) fail('REVOCATION_LEDGER_HEAD_REQUIRED')
    return cloneJson({
      roster: this.roster,
      rosterHistory: this.rosterHistory,
      ledgerEntries: this.ledgerEntries,
      ledgerHead: this.ledgerHead,
    })
  }

  createRecoveryBundle(authentication: ChallengeAuthentication): RecoveryBundle {
    this.#authenticate(authentication)
    const target = this.roster.roster.devices.find(entry => entry.deviceId === authentication.deviceId && entry.deviceGeneration === authentication.deviceGeneration)
    if (!target || target.status !== 'active') fail('DEVICE_NOT_ACTIVE')
    return deepFreeze({
      format: 'RecoveryBundle',
      schemaVersion: 1,
      challengeId: authentication.challenge.challengeId,
      ...this.trustBundle(),
      records: this.allRecords,
      heads: this.currentHeads,
    })
  }

  importRecoveryBundle(bundle: RecoveryBundle, authentication: ChallengeAuthentication): VersionVector {
    this.#authenticate(authentication)
    if (bundle.challengeId !== authentication.challenge.challengeId) fail('REAUTH_BINDING_MISMATCH')
    const verified = verifyRecoveryBundle(bundle, {
      rootPublicKey: this.rootPublicKey,
      expectedVaultId: this.vaultId,
      now: this.now(),
      minimumLedgerSequence: this.ledgerHead?.sequence,
      minimumRevocationCounter: this.roster.roster.revocationCounter,
    })
    const snapshot = this.#snapshot()
    try {
      this.roster = verified.history.at(-1)!
      this.rosterHistory = verified.history
      this.ledgerEntries = cloneJson(bundle.ledgerEntries)
      this.ledgerHead = cloneJson(bundle.ledgerHead)
      this.recordsByOrigin = new Map()
      this.heads = new Map()
      this.versionVector = {}
      for (const record of sortedRecords(bundle.records)) this.#commit(verifySyncRecord(record, rosterAt(this.rosterHistory, record.rosterEpoch)))
      for (const head of bundle.heads) this.#acceptHead(head)
      this.versionVector = mergeVersionVectors(verified.coverage)
      this.#refreshOwnHead()
      return verified.coverage
    } catch (error) {
      this.#restore(snapshot)
      throw error
    }
  }

  payloadDigest(): string {
    return sha256(this.allRecords.map(record => ({ eventId: record.eventId, digest: record.digest })))
  }

  canWrite(): boolean {
    const device = this.roster.roster.devices.find(entry => entry.deviceId === this.device.deviceId && entry.deviceGeneration === this.deviceGeneration)
    return device?.status === 'active' && ['writer', 'admin'].includes(roleFor(this.roster, this.device.deviceId, this.deviceGeneration))
  }
}

export { MultiDeviceChain as SyncChain }
