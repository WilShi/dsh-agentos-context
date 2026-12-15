import { createLocalWriter } from './local-writer.js'
import { ContextError } from './errors.js'
import { assertCondition, clone, hash, oneOf, sha256Canonical, signCanonical, snapshot, text, timestamp, uint, verifyCanonical } from './evolution/common.ts'

const ZERO = 'sha256:' + '0'.repeat(64)
const DOMAIN = 'agentos-revocation-feed/v1'
const DDL = `
CREATE TABLE IF NOT EXISTS ctx_revocation_records (
  sequence INTEGER PRIMARY KEY,
  previous_digest TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  not_before INTEGER NOT NULL,
  not_after INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  digest TEXT NOT NULL,
  signature TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_revocation_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  head_sequence INTEGER NOT NULL,
  head_digest TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
INSERT OR IGNORE INTO ctx_revocation_state(singleton,head_sequence,head_digest,updated_at) VALUES(1,0,'${ZERO}',0);
`

class RevocationError extends ContextError {
  constructor(code: string, message: string) {
    super('INVALID_INPUT')
    this.name = 'RevocationError'
    this.message = message
    Object.defineProperty(this, 'code', { value: code, enumerable: true, configurable: true })
  }
}
function fail(code: string, message: string): never { throw new RevocationError(code, message) }
function domainError(error: any): RevocationError { return error instanceof RevocationError ? error : new RevocationError(typeof error?.code === 'string' ? error.code : 'REVOKE_FAILED', typeof error?.message === 'string' ? error.message : 'Revocation operation failed') }

export interface RevocationPayload { kind: 'candidate' | 'provider' | 'release' | 'device', id: string, reason: string }
export interface RevocationRecord {
  schema_version: 'revocation-feed/v1'
  sequence: number
  previous_digest: string
  issued_at: number
  not_before: number
  not_after: number
  payload: RevocationPayload
  digest: string
  signature: string
}

function unsignedRecord(input: Omit<RevocationRecord, 'schema_version' | 'digest' | 'signature'>) {
  const body = { schema_version: 'revocation-feed/v1' as const, ...clone(input) }
  oneOf(body.payload.kind, ['candidate', 'provider', 'release', 'device'] as const, 'payload.kind')
  text(body.payload.id, 'payload.id')
  text(body.payload.reason, 'payload.reason')
  timestamp(body.issued_at, 'issued_at')
  timestamp(body.not_before, 'not_before')
  timestamp(body.not_after, 'not_after')
  uint(body.sequence, 'sequence', 1)
  assertCondition(body.not_after > body.issued_at && body.not_before <= body.not_after, 'REVOKE_EXPIRED', 'Revocation validity interval is invalid')
  hash(body.previous_digest, 'previous_digest')
  return body
}
function signedRecord(input: Omit<RevocationRecord, 'schema_version' | 'digest' | 'signature'>, signer: any): RevocationRecord {
  const body = unsignedRecord(input)
  const digest = sha256Canonical(body)
  return snapshot({ ...body, digest, signature: signCanonical(DOMAIN, { ...body, digest }, signer.privateKey) })
}
function verifyRecord(record: RevocationRecord, publicKey: any): void {
  const { digest, signature, ...body } = record
  unsignedRecord(body as any)
  assertCondition(digest === sha256Canonical(body), 'REVOKE_CHAIN_INVALID', 'Revocation record digest is invalid')
  assertCondition(verifyCanonical(DOMAIN, { ...body, digest }, signature, publicKey), 'REVOKE_SIGNATURE_INVALID', 'Revocation signature is invalid')
}

export class PersistentRevocationFeed {
  readonly database: any
  readonly writer: any
  readonly signer: any
  readonly now: () => number
  constructor(options: { database: any, signer: any, now?: () => number, writerId?: string, incarnationId?: string, coordinator?: any }) {
    this.database = options.database
    this.signer = options.signer
    this.now = options.now ?? Date.now
    this.database.exec(DDL)
    this.writer = createLocalWriter({ database: this.database, role: 'revocation', writerId: options.writerId, incarnationId: options.incarnationId, coordinator: options.coordinator, commands: {
      'revocation.issue': ({ payload }: { payload: any }) => this.issueNow(payload),
      'revocation.install': ({ payload }: { payload: any }) => this.installNow(payload.records),
    } })
  }
  head() {
    const row = this.database.get('SELECT head_sequence,head_digest,updated_at FROM ctx_revocation_state WHERE singleton=1')
    return { sequence: Number(row?.head_sequence ?? 0), digest: row?.head_digest ?? ZERO, updatedAt: Number(row?.updated_at ?? 0) }
  }
  issue(input: { kind: RevocationPayload['kind'], id: string, reason: string, notBefore?: number, notAfter?: number }): RevocationRecord {
    return this.writer.enqueueSync({ type: 'revocation.issue', scopeId: input.id, effect: { write: true, revocation: true }, payload: input })
  }
  issueNow(input: any): RevocationRecord {
    try {
    const head = this.head(), at = this.now()
    const record = signedRecord({ sequence: head.sequence + 1, previous_digest: head.digest, issued_at: at, not_before: input.notBefore ?? at, not_after: input.notAfter ?? at + 86_400_000, payload: { kind: input.kind, id: input.id, reason: input.reason } }, this.signer)
    assertCondition(record.not_after > at, 'REVOKE_EXPIRED', 'A new revocation must be valid at issue time')
    this.database.run('INSERT INTO ctx_revocation_records(sequence,previous_digest,issued_at,not_before,not_after,payload_json,digest,signature) VALUES(?,?,?,?,?,?,?,?)', record.sequence, record.previous_digest, record.issued_at, record.not_before, record.not_after, JSON.stringify(record.payload), record.digest, record.signature)
    this.database.run('UPDATE ctx_revocation_state SET head_sequence=?,head_digest=?,updated_at=? WHERE singleton=1', record.sequence, record.digest, at)
    return record
    } catch (error) { throw domainError(error) }
  }
  install(records: RevocationRecord[]): { sequence: number, digest: string } {
    return this.writer.enqueueSync({ type: 'revocation.install', scopeId: 'revocation-feed', effect: { write: true, revocation: true }, payload: { records } })
  }
  installNow(records: RevocationRecord[]): { sequence: number, digest: string } {
    try {
    const head = this.head()
    if (!Array.isArray(records) || records.length === 0) return { sequence: head.sequence, digest: head.digest }
    let sequence = head.sequence + 1, previous = head.digest
    for (const record of records) {
      assertCondition(record.sequence === sequence, record.sequence < sequence ? 'REVOKE_ROLLBACK' : 'REVOKE_CHAIN_GAP', 'Revocation sequence is not monotonic')
      assertCondition(record.previous_digest === previous, 'REVOKE_CHAIN_INVALID', 'Revocation previous digest does not match the installed head')
      verifyRecord(record, this.signer.publicKey)
      previous = record.digest
      sequence++
    }
    const now = this.now()
    for (const record of records) this.database.run('INSERT INTO ctx_revocation_records(sequence,previous_digest,issued_at,not_before,not_after,payload_json,digest,signature) VALUES(?,?,?,?,?,?,?,?)', record.sequence, record.previous_digest, record.issued_at, record.not_before, record.not_after, JSON.stringify(record.payload), record.digest, record.signature)
    this.database.run('UPDATE ctx_revocation_state SET head_sequence=?,head_digest=?,updated_at=? WHERE singleton=1', sequence - 1, previous, now)
    return { sequence: sequence - 1, digest: previous }
    } catch (error) { throw domainError(error) }
  }
  list(): RevocationRecord[] {
    return (this.database.all('SELECT * FROM ctx_revocation_records ORDER BY sequence') as any[]).map(row => snapshot({ schema_version: 'revocation-feed/v1', sequence: row.sequence, previous_digest: row.previous_digest, issued_at: row.issued_at, not_before: row.not_before, not_after: row.not_after, payload: JSON.parse(row.payload_json), digest: row.digest, signature: row.signature }))
  }
  status(id: string, now = this.now()) {
    const head = this.head()
    const active = this.list().some(record => record.payload.id === id && record.not_before <= now && record.not_after > now)
    const headRecord = this.list().at(-1)
    return { fresh: headRecord ? headRecord.not_after > now : false, candidate_revoked: active, sequence: head.sequence, head_sequence: head.sequence, head_digest: head.digest }
  }
  async close() { await this.writer.close() }
}
