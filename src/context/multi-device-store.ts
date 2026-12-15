import { LocalWriterError } from './local-writer.js'
import { canonical, cloneJson, deepFreeze, fail, identifier, integer, isPlainObject } from './multi-device/crypto.ts'
import {
  compareVersionVectors,
  mergeVersionVectors,
  normalizeVersionVector,
  verifyRecoveryChallenge,
  verifySyncHead,
  verifySyncRecord,
} from './multi-device/protocol.ts'
import {
  deviceKey,
  verifyRevocationLedger,
  verifyRosterHistory,
} from './multi-device/roster.ts'
import type {
  ChallengeAuthentication,
  RecoveryChallenge,
  RevocationLedgerEntry,
  RevocationLedgerHead,
  SignedDeviceRoster,
  SyncBatch,
  SyncCursor,
  SyncHead,
  SyncRecord,
  TrustBundle,
  VersionVector,
} from './multi-device/types.ts'

export const MULTI_DEVICE_STORE_COMMAND = 'multiDeviceStore.commit'
const ZERO_DIGEST = '0'.repeat(64)

interface SqliteDatabase {
  transaction<T>(work: () => T): T
  get(sql: string, ...params: unknown[]): any
  all(sql: string, ...params: unknown[]): any[]
  run(sql: string, ...params: unknown[]): any
  exec(sql: string): unknown
}

interface WriterCommand {
  commandId?: string
  type: string
  scopeId?: string
  payload: unknown
  outbox?: boolean
  effect?: Record<string, unknown>
}

interface LocalWriterLike {
  database?: SqliteDatabase
  registrations?: Map<string, (input: { payload: any }) => unknown>
  enqueueSync(command: WriterCommand): any
  dispatchSync?(command: WriterCommand): any
}

export interface PersistentTrustState {
  roster: SignedDeviceRoster
  rosterHistory: SignedDeviceRoster[]
  ledgerEntries: RevocationLedgerEntry[]
  ledgerHead: RevocationLedgerHead | null
}

export interface RelayReplayRecord {
  nonce: string
  eventId: string | null
  seenAt: number
}

export interface AppendOptions {
  expectedCursor?: SyncCursor | null
  cursor?: SyncCursor
  reauthentication?: ChallengeAuthentication
  relay?: { nonce: string, eventId?: string }
  commandId?: string
}

export type MultiDeviceStoreOperation =
  | { type: 'trust', trust: PersistentTrustState }
  | { type: 'append', record: SyncRecord, head: SyncHead, historical?: boolean } & AppendOptions
  | { type: 'ingest', records: SyncRecord[], heads?: SyncHead[], historical?: boolean } & AppendOptions
  | { type: 'cursor', expected: SyncCursor | null, next: SyncCursor }
  | { type: 'challenge', authentication: ChallengeAuthentication, expectedNonce?: string, now?: number }
  | { type: 'relay', nonce: string, eventId?: string, now?: number }
  | { type: 'retention', deviceId: string, deviceGeneration: number, firstAvailableSequence: number }
  | { type: 'changes', cursor?: SyncCursor | null, full?: boolean, limit?: number, reauthentication?: ChallengeAuthentication, expectedNonce?: string }

const DDL = `
CREATE TABLE IF NOT EXISTS ctx_md_rosters (
  vault_id TEXT NOT NULL, roster_epoch INTEGER NOT NULL, roster_json TEXT NOT NULL,
  PRIMARY KEY(vault_id,roster_epoch)
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_md_ledger_entries (
  vault_id TEXT NOT NULL, sequence INTEGER NOT NULL, entry_json TEXT NOT NULL,
  PRIMARY KEY(vault_id,sequence)
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_md_trust (
  vault_id TEXT PRIMARY KEY, roster_epoch INTEGER NOT NULL, ledger_head_json TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_md_records (
  vault_id TEXT NOT NULL, origin_key TEXT NOT NULL, sequence INTEGER NOT NULL,
  event_id TEXT NOT NULL, digest TEXT NOT NULL, previous_digest TEXT NOT NULL, record_json TEXT NOT NULL,
  PRIMARY KEY(vault_id,origin_key,sequence), UNIQUE(vault_id,event_id)
) STRICT;
CREATE INDEX IF NOT EXISTS ctx_md_records_event ON ctx_md_records(vault_id,event_id);
CREATE TABLE IF NOT EXISTS ctx_md_heads (
  vault_id TEXT NOT NULL, origin_key TEXT NOT NULL, head_json TEXT NOT NULL,
  PRIMARY KEY(vault_id,origin_key)
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_md_state (
  vault_id TEXT PRIMARY KEY, vector_json TEXT NOT NULL, cursor_json TEXT, retention_epoch INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_md_retention (
  vault_id TEXT NOT NULL, origin_key TEXT NOT NULL, first_sequence INTEGER NOT NULL,
  PRIMARY KEY(vault_id,origin_key)
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_md_challenges (
  vault_id TEXT NOT NULL, challenge_id TEXT NOT NULL, digest TEXT NOT NULL,
  challenge_json TEXT NOT NULL, consumed_at INTEGER NOT NULL,
  PRIMARY KEY(vault_id,challenge_id), UNIQUE(vault_id,digest)
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_md_relay_replays (
  vault_id TEXT NOT NULL, nonce TEXT NOT NULL, event_id TEXT,
  replay_json TEXT NOT NULL, seen_at INTEGER NOT NULL,
  PRIMARY KEY(vault_id,nonce), UNIQUE(vault_id,event_id)
) STRICT;
`

const writers = new WeakMap<LocalWriterLike, Map<string, PersistentMultiDeviceStore>>()

function encode(value: unknown): string { return JSON.stringify(value === undefined ? null : value) }
function decode<T>(value: string | null): T | null { return value === null ? null : JSON.parse(value) as T }
function copy<T>(value: T): T { return cloneJson(value) }
function sameJson(left: unknown, right: unknown): boolean { return canonical(left) === canonical(right) }

function normalizeCursor(input: SyncCursor): SyncCursor {
  if (!isPlainObject(input) || input.format !== 'SyncCursor' || input.schemaVersion !== 1) fail('INVALID_SYNC_CURSOR')
  integer(input.retentionEpoch, 'cursor.retentionEpoch')
  integer(input.rosterEpoch, 'cursor.rosterEpoch')
  integer(input.revocationCounter, 'cursor.revocationCounter')
  return {
    format: 'SyncCursor', schemaVersion: 1,
    versionVector: normalizeVersionVector(input.versionVector),
    retentionEpoch: input.retentionEpoch,
    rosterEpoch: input.rosterEpoch,
    revocationCounter: input.revocationCounter,
  }
}

function sortedRecords(records: Iterable<SyncRecord>): SyncRecord[] {
  return [...records].sort((a, b) => deviceKey(a.deviceId, a.deviceGeneration).localeCompare(deviceKey(b.deviceId, b.deviceGeneration)) || a.sequence - b.sequence)
}

/**
 * Durable signed multi-device metadata. Every mutation is dispatched through
 * the owning LocalWriter, so SQLite domain writes can join the same transaction
 * with applyInTransaction() from a registered host command.
 */
export class PersistentMultiDeviceStore {
  readonly database: SqliteDatabase
  readonly localWriter: LocalWriterLike
  readonly vaultId: string
  readonly rootPublicKey: string
  readonly now: () => number
  readonly persistent = true
  readonly kind = 'sqlite-multi-device-store-v1'

  constructor(options: {
    database?: SqliteDatabase
    db?: SqliteDatabase
    localWriter?: LocalWriterLike
    writer?: LocalWriterLike
    vaultId: string
    rootPublicKey: string
    now?: () => number
    trust?: PersistentTrustState
  }) {
    const writer = options.localWriter ?? options.writer
    if (!writer || typeof writer.enqueueSync !== 'function') fail('INVALID_INPUT', { field: 'localWriter' })
    const database = options.database ?? options.db ?? writer.database
    if (!database || !['transaction', 'get', 'all', 'run', 'exec'].every(method => typeof (database as any)[method] === 'function')) {
      fail('INVALID_INPUT', { field: 'database' })
    }
    this.database = database
    this.localWriter = writer
    this.vaultId = identifier(options.vaultId, 'vaultId')
    this.rootPublicKey = identifier(options.rootPublicKey, 'rootPublicKey')
    this.now = options.now ?? Date.now
    this.database.transaction(() => {
      this.database.exec(DDL)
      this.database.run('INSERT OR IGNORE INTO ctx_md_state(vault_id,vector_json,cursor_json,retention_epoch) VALUES (?,?,NULL,0)', this.vaultId, '{}')
    })
    let stores = writers.get(writer)
    if (!stores) {
      stores = new Map()
      writers.set(writer, stores)
      if (!writer.registrations || typeof writer.registrations.set !== 'function') fail('INVALID_INPUT', { field: 'localWriter.registrations' })
      if (writer.registrations.has(MULTI_DEVICE_STORE_COMMAND)) fail('COMMAND_ALREADY_REGISTERED', { field: MULTI_DEVICE_STORE_COMMAND })
      writer.registrations.set(MULTI_DEVICE_STORE_COMMAND, ({ payload }) => {
        try {
          const store = stores!.get(payload?.vaultId)
          if (!store) fail('VAULT_MISMATCH')
          return store.applyInTransaction(payload.operation)
        } catch (cause) {
          const error = cause as { code?: string, field?: string, retryable?: boolean, details?: Record<string, unknown> }
          if (!error?.code || error.code === 'STORE_FAILURE') throw cause
          throw Object.assign(new LocalWriterError(error.code, error.code), {
            field: error.field, retryable: error.retryable ?? false, details: error.details,
          })
        }
      })
    }
    if (stores.has(this.vaultId)) fail('STORE_ALREADY_REGISTERED', { field: this.vaultId })
    stores.set(this.vaultId, this)
    if (options.trust) this.saveTrust(options.trust)
  }

  private dispatch<T>(operation: MultiDeviceStoreOperation, commandId?: string): T {
    const command: WriterCommand = {
      commandId, type: MULTI_DEVICE_STORE_COMMAND, scopeId: this.vaultId,
      payload: { vaultId: this.vaultId, operation },
      effect: { write: true, sync: true, multiDevice: true },
    }
    return (this.localWriter.dispatchSync?.(command) ?? this.localWriter.enqueueSync(command)) as T
  }

  /** Escape hatch for a host-registered synchronous LocalWriter command. */
  applyInTransaction(operation: MultiDeviceStoreOperation): any {
    switch (operation.type) {
      case 'trust': return this.saveTrustNow(operation.trust)
      case 'append': {
        const result = this.appendNow([operation.record], [operation.head], operation.historical === true)
        this.finishMutation(operation, result.vector)
        return { ...result, cursor: this.loadCursor() }
      }
      case 'ingest': {
        const result = this.appendNow(operation.records, operation.heads ?? [], operation.historical === true)
        this.finishMutation(operation, result.vector)
        return { ...result, cursor: this.loadCursor() }
      }
      case 'cursor': return this.compareAndSetCursorNow(operation.expected, operation.next)
      case 'challenge': return this.consumeChallengeNow(operation.authentication, operation)
      case 'relay': return this.recordRelayNonceNow(operation.nonce, operation.eventId, operation.now)
      case 'retention': return this.markRetentionFloorNow(operation.deviceId, operation.deviceGeneration, operation.firstAvailableSequence)
      case 'changes': {
        if (operation.reauthentication) this.consumeChallengeNow(operation.reauthentication, operation)
        return this.buildChanges(operation.cursor, { ...operation, authenticated: true })
      }
    }
  }

  private state(): { vector: VersionVector, cursor: SyncCursor | null, retentionEpoch: number } {
    const row = this.database.get('SELECT * FROM ctx_md_state WHERE vault_id=?', this.vaultId)
    if (!row) fail('STORE_UNAVAILABLE')
    return {
      vector: normalizeVersionVector(JSON.parse(row.vector_json)),
      cursor: row.cursor_json === null ? null : normalizeCursor(JSON.parse(row.cursor_json)),
      retentionEpoch: integer(Number(row.retention_epoch), 'retentionEpoch'),
    }
  }

  private setState(vector: VersionVector, cursor: SyncCursor | null | undefined, retentionEpoch = this.state().retentionEpoch): void {
    const normalized = mergeVersionVectors(vector)
    const encodedCursor = cursor === undefined ? this.state().cursor : cursor
    this.database.run(`UPDATE ctx_md_state SET vector_json=?,cursor_json=?,retention_epoch=? WHERE vault_id=?`,
      encode(normalized), encodedCursor === null ? null : encode(normalizeCursor(encodedCursor)), retentionEpoch, this.vaultId)
  }

  loadRoster(): SignedDeviceRoster | null { return this.loadTrust()?.roster ?? null }
  getRoster(): SignedDeviceRoster | null { return this.loadRoster() }

  loadTrust(): PersistentTrustState | null {
    const current = this.database.get('SELECT * FROM ctx_md_trust WHERE vault_id=?', this.vaultId)
    if (!current) return null
    const rosterHistory = this.database.all('SELECT roster_json FROM ctx_md_rosters WHERE vault_id=? ORDER BY roster_epoch', this.vaultId).map(row => JSON.parse(row.roster_json))
    const ledgerEntries = this.database.all('SELECT entry_json FROM ctx_md_ledger_entries WHERE vault_id=? ORDER BY sequence', this.vaultId).map(row => JSON.parse(row.entry_json))
    const roster = rosterHistory.find((entry: SignedDeviceRoster) => entry.roster.rosterEpoch === Number(current.roster_epoch))
    if (!roster) fail('ROSTER_HISTORY_HEAD_MISMATCH')
    return copy({ roster, rosterHistory, ledgerEntries, ledgerHead: decode<RevocationLedgerHead>(current.ledger_head_json) })
  }

  trustBundle(): TrustBundle {
    const trust = this.loadTrust()
    if (!trust?.ledgerHead) fail('REVOCATION_LEDGER_HEAD_REQUIRED')
    return copy({ ...trust, ledgerHead: trust.ledgerHead })
  }

  getTrustHead(): RevocationLedgerHead | null { return this.loadTrust()?.ledgerHead ?? null }

  saveRoster(roster: SignedDeviceRoster, options: Partial<PersistentTrustState> = {}): PersistentTrustState {
    const previous = this.loadTrust()
    const history = options.rosterHistory ?? [...(previous?.rosterHistory ?? []).filter(entry => entry.roster.rosterEpoch !== roster.roster.rosterEpoch), roster]
    return this.dispatch({ type: 'trust', trust: {
      roster,
      rosterHistory: history.sort((a, b) => a.roster.rosterEpoch - b.roster.rosterEpoch),
      ledgerEntries: options.ledgerEntries ?? previous?.ledgerEntries ?? [],
      ledgerHead: options.ledgerHead === undefined ? previous?.ledgerHead ?? null : options.ledgerHead,
    } })
  }

  saveTrust(trust: PersistentTrustState): PersistentTrustState { return this.dispatch({ type: 'trust', trust }) }

  private saveTrustNow(input: PersistentTrustState): PersistentTrustState {
    const trust = copy(input)
    const previous = this.loadTrust()
    const history = verifyRosterHistory(trust.rosterHistory, { rootPublicKey: this.rootPublicKey, expectedVaultId: this.vaultId, now: this.now() })
    const current = history.at(-1)!
    if (!sameJson(current, trust.roster)) fail('ROSTER_HISTORY_HEAD_MISMATCH')
    if (previous && (current.roster.rosterEpoch < previous.roster.roster.rosterEpoch || current.roster.revocationCounter < previous.roster.roster.revocationCounter)) fail('TRUST_ROLLBACK')
    let ledgerHead: RevocationLedgerHead | null = null
    if (trust.ledgerHead) {
      const ledger = verifyRevocationLedger(trust.ledgerEntries, trust.ledgerHead, {
        rootPublicKey: this.rootPublicKey, expectedVaultId: this.vaultId,
        minimumSequence: previous?.ledgerHead?.sequence,
        minimumRevocationCounter: previous?.roster.roster.revocationCounter,
      })
      if (ledger.head.rosterEpoch !== current.roster.rosterEpoch || ledger.head.revocationCounter !== current.roster.revocationCounter) fail('TRUST_HEAD_MISMATCH')
      trust.ledgerEntries = ledger.entries
      ledgerHead = ledger.head
    } else if (trust.ledgerEntries.length) fail('REVOCATION_LEDGER_HEAD_REQUIRED')
    this.database.run('DELETE FROM ctx_md_rosters WHERE vault_id=?', this.vaultId)
    for (const roster of history) this.database.run('INSERT INTO ctx_md_rosters(vault_id,roster_epoch,roster_json) VALUES (?,?,?)', this.vaultId, roster.roster.rosterEpoch, encode(roster))
    this.database.run('DELETE FROM ctx_md_ledger_entries WHERE vault_id=?', this.vaultId)
    for (const entry of trust.ledgerEntries) this.database.run('INSERT INTO ctx_md_ledger_entries(vault_id,sequence,entry_json) VALUES (?,?,?)', this.vaultId, entry.sequence, encode(entry))
    this.database.run(`INSERT INTO ctx_md_trust(vault_id,roster_epoch,ledger_head_json) VALUES (?,?,?)
      ON CONFLICT(vault_id) DO UPDATE SET roster_epoch=excluded.roster_epoch,ledger_head_json=excluded.ledger_head_json`,
      this.vaultId, current.roster.rosterEpoch, ledgerHead ? encode(ledgerHead) : null)
    const state = this.state()
    if (state.cursor && (state.cursor.rosterEpoch > current.roster.rosterEpoch || state.cursor.revocationCounter > current.roster.revocationCounter)) fail('CURSOR_FROM_FUTURE')
    return this.loadTrust()!
  }

  private rosterAt(epoch: number): SignedDeviceRoster {
    const roster = this.loadTrust()?.rosterHistory.find(entry => entry.roster.rosterEpoch === epoch)
    if (!roster) fail('UNKNOWN_ROSTER_EPOCH', { field: String(epoch) })
    return roster
  }

  private appendNow(recordsInput: SyncRecord[], headsInput: SyncHead[], historical: boolean): { accepted: number, records: SyncRecord[], heads: SyncHead[], vector: VersionVector } {
    if (!Array.isArray(recordsInput) || !Array.isArray(headsInput)) fail('INVALID_INPUT')
    const trust = this.loadTrust()
    if (!trust) fail('ROSTER_REQUIRED')
    const accepted: SyncRecord[] = []
    const records = sortedRecords(recordsInput)
    for (const candidate of records) {
      const key = deviceKey(candidate.deviceId, candidate.deviceGeneration)
      if (!historical && candidate.rosterEpoch !== trust.roster.roster.rosterEpoch) fail(candidate.rosterEpoch < trust.roster.roster.rosterEpoch ? 'ROSTER_ROLLBACK' : 'ROSTER_FROM_FUTURE')
      if (!historical && candidate.revocationCounter < trust.roster.roster.revocationCounter) fail('REVOCATION_ROLLBACK')
      const record = verifySyncRecord(candidate, this.rosterAt(candidate.rosterEpoch))
      const rows = this.database.all('SELECT sequence,digest,record_json FROM ctx_md_records WHERE vault_id=? AND origin_key=? ORDER BY sequence', this.vaultId, key)
      const latest = rows.at(-1)
      if (latest && record.sequence <= Number(latest.sequence)) {
        const occupied = rows.find(row => Number(row.sequence) === record.sequence)
        if (occupied) fail(occupied.digest === record.digest ? 'REPLAY_REJECTED' : 'FORK_DETECTED', { field: key + ':' + record.sequence })
        fail('SEQUENCE_ROLLBACK', { field: key + ':' + record.sequence })
      }
      if (record.sequence !== rows.length + 1) fail('SEQUENCE_GAP', { retryable: true, field: key + ':' + record.sequence })
      if (record.previousDigest !== (latest?.digest ?? ZERO_DIGEST)) fail('PREDECESSOR_DIGEST_MISMATCH', { field: key })
      const collision = this.database.get('SELECT digest FROM ctx_md_records WHERE vault_id=? AND event_id=?', this.vaultId, record.eventId)
      if (collision) fail(collision.digest === record.digest ? 'REPLAY_REJECTED' : 'EVENT_REPLAY', { field: record.eventId })
      this.database.run(`INSERT INTO ctx_md_records(vault_id,origin_key,sequence,event_id,digest,previous_digest,record_json)
        VALUES (?,?,?,?,?,?,?)`, this.vaultId, key, record.sequence, record.eventId, record.digest, record.previousDigest, encode(record))
      accepted.push(record)
    }
    const heads: SyncHead[] = []
    for (const candidate of headsInput) {
      const key = deviceKey(candidate.deviceId, candidate.deviceGeneration)
      const row = this.database.get('SELECT record_json FROM ctx_md_records WHERE vault_id=? AND origin_key=? AND sequence=?', this.vaultId, key, candidate.sequence)
      if (candidate.sequence > 0 && !row) fail('HEAD_COVERAGE_GAP', { retryable: true, field: key })
      const record = candidate.sequence === 0 ? null : row ? JSON.parse(row.record_json) : undefined
      const head = verifySyncHead(candidate, this.rosterAt(candidate.rosterEpoch), record)
      const previousRow = this.database.get('SELECT head_json FROM ctx_md_heads WHERE vault_id=? AND origin_key=?', this.vaultId, key)
      if (previousRow) {
        const previous = JSON.parse(previousRow.head_json) as SyncHead
        if (head.sequence < previous.sequence || (head.sequence === previous.sequence && head.issuedAt < previous.issuedAt)) fail('HEAD_ROLLBACK', { field: key })
        if (head.sequence === previous.sequence && head.digest !== previous.digest) fail('FORK_DETECTED', { field: key })
      }
      this.database.run(`INSERT INTO ctx_md_heads(vault_id,origin_key,head_json) VALUES (?,?,?)
        ON CONFLICT(vault_id,origin_key) DO UPDATE SET head_json=excluded.head_json`, this.vaultId, key, encode(head))
      heads.push(head)
    }
    let vector = this.state().vector
    for (const record of accepted) vector = mergeVersionVectors(vector, { [deviceKey(record.deviceId, record.deviceGeneration)]: record.sequence })
    this.setState(vector, undefined)
    return { accepted: accepted.length, records: accepted, heads, vector }
  }

  appendSignedRecord(record: SyncRecord, head: SyncHead, options: AppendOptions = {}) {
    return this.dispatch<{ accepted: number, records: SyncRecord[], heads: SyncHead[], vector: VersionVector, cursor: SyncCursor }>({ ...options, type: 'append', record, head }, options.commandId)
  }
  appendSigned(record: SyncRecord, head: SyncHead, options: AppendOptions = {}) { return this.appendSignedRecord(record, head, options) }
  append(record: SyncRecord, head: SyncHead, options: AppendOptions = {}) { return this.appendSignedRecord(record, head, options) }

  ingest(batch: SyncBatch | SyncRecord[] | { records: SyncRecord[], heads?: SyncHead[], mode?: 'full' | 'incremental' }, options: AppendOptions = {}) {
    const value = Array.isArray(batch) ? { records: batch, heads: [], mode: 'incremental' as const } : batch
    return this.dispatch<{ accepted: number, records: SyncRecord[], heads: SyncHead[], vector: VersionVector, cursor: SyncCursor }>({
      ...options, type: 'ingest', records: value.records, heads: value.heads ?? [], historical: value.mode === 'full',
      cursor: options.cursor ?? ('cursor' in value ? value.cursor as SyncCursor : undefined),
    }, options.commandId)
  }

  private finishMutation(options: AppendOptions, vector: VersionVector): void {
    if (options.reauthentication) this.consumeChallengeNow(options.reauthentication, {})
    if (options.relay) this.recordRelayNonceNow(options.relay.nonce, options.relay.eventId)
    if (options.expectedCursor !== undefined || options.cursor !== undefined) {
      const current = this.loadCursor()
      if (!sameJson(current, options.expectedCursor ?? null)) fail('CURSOR_CONFLICT', { retryable: true })
      if (!options.cursor) fail('INVALID_SYNC_CURSOR')
      const next = this.validateCursor(options.cursor, vector)
      this.setState(vector, next)
    }
  }

  private validateCursor(input: SyncCursor, vector = this.state().vector): SyncCursor {
    const cursor = normalizeCursor(input)
    const trust = this.loadTrust()
    if (trust && (cursor.rosterEpoch > trust.roster.roster.rosterEpoch || cursor.revocationCounter > trust.roster.roster.revocationCounter)) fail('CURSOR_FROM_FUTURE')
    for (const [key, sequence] of Object.entries(cursor.versionVector)) {
      const row = this.database.get('SELECT MAX(sequence) AS sequence FROM ctx_md_records WHERE vault_id=? AND origin_key=?', this.vaultId, key)
      if (sequence > Number(row?.sequence ?? 0)) fail('CURSOR_AHEAD', { field: key })
    }
    if (compareVersionVectors(cursor.versionVector, vector) === 'ahead') fail('CURSOR_AHEAD')
    return cursor
  }

  loadCursor(): SyncCursor | null { return this.state().cursor }
  getCursor(): SyncCursor {
    const state = this.state()
    if (state.cursor) return copy(state.cursor)
    const trust = this.loadTrust()
    return deepFreeze({ format: 'SyncCursor', schemaVersion: 1, versionVector: copy(state.vector), retentionEpoch: state.retentionEpoch,
      rosterEpoch: trust?.roster.roster.rosterEpoch ?? 0, revocationCounter: trust?.roster.roster.revocationCounter ?? 0 })
  }
  getVersionVector(): VersionVector { return copy(this.state().vector) }

  compareAndSetCursor(expected: SyncCursor | null, next: SyncCursor, commandId?: string): SyncCursor {
    return this.dispatch({ type: 'cursor', expected, next }, commandId)
  }

  private compareAndSetCursorNow(expected: SyncCursor | null, next: SyncCursor): SyncCursor {
    const current = this.loadCursor()
    if (!sameJson(current, expected)) fail('CURSOR_CONFLICT', { retryable: true })
    const normalized = this.validateCursor(next)
    if (this.isCursorStale(normalized).stale) fail('CURSOR_REAUTH_REQUIRED', { retryable: true, details: { resyncRequired: 'full', reauthenticationRequired: true, staleCursor: true } })
    this.setState(this.state().vector, normalized)
    return copy(normalized)
  }

  consumeChallenge(authentication: ChallengeAuthentication | RecoveryChallenge, options: { deviceId?: string, deviceGeneration?: number, expectedNonce?: string, now?: number, commandId?: string } = {}) {
    const auth: ChallengeAuthentication = 'challenge' in authentication ? authentication : {
      challenge: authentication, deviceId: options.deviceId ?? authentication.deviceId,
      deviceGeneration: options.deviceGeneration ?? authentication.newDeviceGeneration,
    }
    return this.dispatch<RecoveryChallenge>({ type: 'challenge', authentication: auth, ...options }, options.commandId)
  }
  consumeRecoveryChallenge(authentication: ChallengeAuthentication | RecoveryChallenge, options: { deviceId?: string, deviceGeneration?: number, expectedNonce?: string, now?: number, commandId?: string } = {}) {
    return this.consumeChallenge(authentication, options)
  }

  private consumeChallengeNow(authentication: ChallengeAuthentication, options: { expectedNonce?: string, now?: number }): RecoveryChallenge {
    const challenge = verifyRecoveryChallenge(authentication.challenge, {
      rootPublicKey: this.rootPublicKey, expectedVaultId: this.vaultId,
      expectedDeviceId: authentication.deviceId, expectedGeneration: authentication.deviceGeneration,
      expectedNonce: options.expectedNonce, now: options.now ?? this.now(),
    })
    if (this.database.get('SELECT 1 AS used FROM ctx_md_challenges WHERE vault_id=? AND (challenge_id=? OR digest=?)', this.vaultId, challenge.challengeId, challenge.digest)) {
      fail('CHALLENGE_REPLAY', { field: challenge.challengeId })
    }
    this.database.run('INSERT INTO ctx_md_challenges(vault_id,challenge_id,digest,challenge_json,consumed_at) VALUES (?,?,?,?,?)',
      this.vaultId, challenge.challengeId, challenge.digest, encode(challenge), options.now ?? this.now())
    return challenge
  }

  isChallengeConsumed(challengeId: string): boolean {
    return Boolean(this.database.get('SELECT 1 AS used FROM ctx_md_challenges WHERE vault_id=? AND challenge_id=?', this.vaultId, identifier(challengeId, 'challengeId')))
  }

  recordRelayNonce(nonce: string, options: { eventId?: string, now?: number, commandId?: string } = {}): RelayReplayRecord {
    return this.dispatch({ type: 'relay', nonce, ...options }, options.commandId)
  }
  consumeRelayNonce(nonce: string, options: { eventId?: string, now?: number, commandId?: string } = {}): RelayReplayRecord {
    return this.recordRelayNonce(nonce, options)
  }

  private recordRelayNonceNow(nonceInput: string, eventId?: string, at?: number): RelayReplayRecord {
    const nonce = identifier(nonceInput, 'relay.nonce')
    const event = eventId === undefined ? null : identifier(eventId, 'relay.eventId')
    if (this.database.get('SELECT 1 AS seen FROM ctx_md_relay_replays WHERE vault_id=? AND nonce=?', this.vaultId, nonce)) fail('REPLAYED_NONCE', { field: 'relay.nonce' })
    if (event && this.database.get('SELECT 1 AS seen FROM ctx_md_relay_replays WHERE vault_id=? AND event_id=?', this.vaultId, event)) fail('REPLAY_REJECTED', { field: 'relay.eventId' })
    const replay: RelayReplayRecord = { nonce, eventId: event, seenAt: integer(at ?? this.now(), 'relay.seenAt') }
    this.database.run('INSERT INTO ctx_md_relay_replays(vault_id,nonce,event_id,replay_json,seen_at) VALUES (?,?,?,?,?)',
      this.vaultId, nonce, event, encode(replay), replay.seenAt)
    return copy(replay)
  }

  getRelayReplay(nonce: string): RelayReplayRecord | null {
    const row = this.database.get('SELECT replay_json FROM ctx_md_relay_replays WHERE vault_id=? AND nonce=?', this.vaultId, nonce)
    return row ? JSON.parse(row.replay_json) : null
  }
  hasRelayNonce(nonce: string): boolean { return this.getRelayReplay(nonce) !== null }

  listRecords(): SyncRecord[] {
    const records = this.database.all('SELECT record_json FROM ctx_md_records WHERE vault_id=?', this.vaultId).map(row => JSON.parse(row.record_json) as SyncRecord)
    return copy(sortedRecords(records))
  }
  get allRecords(): SyncRecord[] { return this.listRecords() }
  getRecord(deviceId: string, deviceGeneration: number, sequence: number): SyncRecord | null {
    const row = this.database.get('SELECT record_json FROM ctx_md_records WHERE vault_id=? AND origin_key=? AND sequence=?', this.vaultId, deviceKey(deviceId, deviceGeneration), sequence)
    return row ? JSON.parse(row.record_json) : null
  }
  getHead(deviceId: string, deviceGeneration: number): SyncHead | null {
    const row = this.database.get('SELECT head_json FROM ctx_md_heads WHERE vault_id=? AND origin_key=?', this.vaultId, deviceKey(deviceId, deviceGeneration))
    return row ? JSON.parse(row.head_json) : null
  }
  listHeads(): SyncHead[] {
    return copy(this.database.all('SELECT head_json FROM ctx_md_heads WHERE vault_id=? ORDER BY origin_key', this.vaultId).map(row => JSON.parse(row.head_json)))
  }

  markRetentionFloor(deviceId: string, deviceGeneration: number, firstAvailableSequence: number, commandId?: string): number {
    return this.dispatch({ type: 'retention', deviceId, deviceGeneration, firstAvailableSequence }, commandId)
  }
  private markRetentionFloorNow(deviceId: string, deviceGeneration: number, firstAvailableSequence: number): number {
    const key = deviceKey(deviceId, deviceGeneration)
    integer(firstAvailableSequence, 'firstAvailableSequence', 1)
    const row = this.database.get('SELECT MAX(sequence) AS sequence FROM ctx_md_records WHERE vault_id=? AND origin_key=?', this.vaultId, key)
    if (firstAvailableSequence > Number(row?.sequence ?? 0) + 1) fail('RETENTION_AHEAD_OF_CHAIN')
    const state = this.state()
    this.database.run(`INSERT INTO ctx_md_retention(vault_id,origin_key,first_sequence) VALUES (?,?,?)
      ON CONFLICT(vault_id,origin_key) DO UPDATE SET first_sequence=excluded.first_sequence`, this.vaultId, key, firstAvailableSequence)
    this.setState(state.vector, state.cursor, state.retentionEpoch + 1)
    return state.retentionEpoch + 1
  }

  private isCursorStale(cursor: SyncCursor): { stale: boolean } {
    const state = this.state()
    const trust = this.loadTrust()
    let stale = cursor.retentionEpoch < state.retentionEpoch
    if (trust && (cursor.rosterEpoch < trust.roster.roster.rosterEpoch || cursor.revocationCounter < trust.roster.roster.revocationCounter)) stale = true
    for (const row of this.database.all('SELECT origin_key,first_sequence FROM ctx_md_retention WHERE vault_id=?', this.vaultId)) {
      if ((cursor.versionVector[row.origin_key] ?? 0) < Number(row.first_sequence) - 1) stale = true
    }
    return { stale }
  }

  changes(cursor?: SyncCursor | null, options: { full?: boolean, limit?: number, reauthentication?: ChallengeAuthentication, expectedNonce?: string, commandId?: string } = {}): SyncBatch {
    if (options.reauthentication) return this.dispatch({ type: 'changes', cursor, ...options }, options.commandId)
    return this.buildChanges(cursor, { ...options, authenticated: false })
  }

  private buildChanges(cursorInput: SyncCursor | null | undefined, options: { full?: boolean, limit?: number, authenticated: boolean }): SyncBatch {
    const current = this.getCursor()
    const position = cursorInput == null ? { ...current, versionVector: {} } : normalizeCursor(cursorInput)
    const positionTrust = this.loadTrust()
    if (positionTrust && (position.rosterEpoch > positionTrust.roster.roster.rosterEpoch || position.revocationCounter > positionTrust.roster.roster.revocationCounter)) fail('CURSOR_FROM_FUTURE')
    const requiresFull = options.full === true || this.isCursorStale(position).stale
    if (requiresFull && !options.authenticated) fail('CURSOR_REAUTH_REQUIRED', {
      retryable: true, details: { resyncRequired: 'full', reauthenticationRequired: true, staleCursor: this.isCursorStale(position).stale },
    })
    const all = this.listRecords()
    const selected = requiresFull ? all : all.filter(record => record.sequence > (position.versionVector[deviceKey(record.deviceId, record.deviceGeneration)] ?? 0))
    const limit = integer(options.limit ?? 1000, 'limit', 1)
    const delivered = selected.slice(0, limit)
    const complete = requiresFull || delivered.length === selected.length
    const nextVector = requiresFull ? {} : { ...position.versionVector }
    for (const record of delivered) nextVector[deviceKey(record.deviceId, record.deviceGeneration)] = record.sequence
    const state = this.state()
    const trust = this.loadTrust()
    const nextCursor: SyncCursor = { format: 'SyncCursor', schemaVersion: 1, versionVector: normalizeVersionVector(nextVector),
      retentionEpoch: state.retentionEpoch, rosterEpoch: trust?.roster.roster.rosterEpoch ?? position.rosterEpoch,
      revocationCounter: trust?.roster.roster.revocationCounter ?? position.revocationCounter }
    const heads = complete ? this.listHeads() : []
    if (complete) {
      const covered = new Set(heads.map(head => deviceKey(head.deviceId, head.deviceGeneration)))
      for (const record of all) if (!covered.has(deviceKey(record.deviceId, record.deviceGeneration))) fail('SIGNED_HEAD_REQUIRED')
    }
    return deepFreeze({ format: 'SyncBatch', schemaVersion: 1, mode: requiresFull ? 'full' : 'incremental',
      records: copy(delivered), heads, cursor: nextCursor, complete,
      coverage: { from: requiresFull ? Object.fromEntries([...new Set(all.map(record => deviceKey(record.deviceId, record.deviceGeneration)))].sort().map(key => [key, 0])) : position.versionVector, to: nextCursor.versionVector } })
  }

  snapshot() {
    return {
      format: 'PersistentMultiDeviceSnapshot', schemaVersion: 1, vaultId: this.vaultId,
      trust: this.loadTrust(), records: this.listRecords(), heads: this.listHeads(),
      versionVector: this.getVersionVector(), cursor: this.loadCursor(), retentionEpoch: this.state().retentionEpoch,
      usedChallenges: this.database.all('SELECT challenge_id FROM ctx_md_challenges WHERE vault_id=? ORDER BY challenge_id', this.vaultId).map(row => row.challenge_id),
      relayReplays: this.database.all('SELECT replay_json FROM ctx_md_relay_replays WHERE vault_id=? ORDER BY nonce', this.vaultId).map(row => JSON.parse(row.replay_json)),
    }
  }
}

export function createPersistentMultiDeviceStore(options: ConstructorParameters<typeof PersistentMultiDeviceStore>[0]): PersistentMultiDeviceStore {
  return new PersistentMultiDeviceStore(options)
}
