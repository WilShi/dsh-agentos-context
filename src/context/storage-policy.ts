import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ContextError } from './errors.js'
import { createLocalWriter } from './local-writer.js'
import { assertWritableDirectory } from './filesystem-policy.ts'

class StoragePolicyError extends ContextError {
  constructor(code: string, message: string) {
    super('INVALID_INPUT')
    this.name = 'StoragePolicyError'
    this.message = message
    Object.defineProperty(this, 'code', { value: code, enumerable: true, configurable: true })
  }
}
function policyFail(code: string, message: string): never { throw new StoragePolicyError(code, message) }

const CLOUD_PATTERN = /dropbox|onedrive|icloud|cloudstorage|nextcloud|synologydrive|googledrive|google[ -]?drive|seafile|pcloud|resilio|syncthing/iu
function nearestExisting(value: string): string {
  let current = path.resolve(value)
  for (;;) {
    if (fs.existsSync(current)) return fs.realpathSync.native(current)
    const parent = path.dirname(current)
    if (parent === current) return current
    current = parent
  }
}
export function assertSqliteLocation(filePath: string, options: { kind?: 'sqlite' | 'encrypted-backup', encrypted?: boolean, network?: boolean, fileSystemType?: string } = {}) {
  if (filePath === ':memory:') return { path: filePath, cloudSync: false, network: false, kind: options.kind ?? 'sqlite' }
  const kind = options.kind ?? 'sqlite'
  const uncNetwork = filePath.startsWith('\\\\') || filePath.startsWith('//')
  if (kind === 'sqlite' && uncNetwork) policyFail('NETWORK_SQLITE_FORBIDDEN', 'Live SQLite/WAL files require a reliable local filesystem')
  if (kind === 'encrypted-backup' && options.encrypted !== true) policyFail('BACKUP_ENCRYPTION_REQUIRED', 'Cloud or network backup destinations require committed encrypted objects')
  assertWritableDirectory(path.dirname(filePath))
  if (uncNetwork) return { path: filePath, realPath: filePath, cloudSync: false, network: true, kind }
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) policyFail('DATA_DIRECTORY_INVALID', 'SQLite and backup paths must be absolute')
  const realPath = nearestExisting(filePath)
  const cloudSync = CLOUD_PATTERN.test(realPath)
  const network = options.network === true || /^(?:cifs|nfs|smb|network|fuse.sshfs)$/iu.test(options.fileSystemType ?? '') || realPath.startsWith('/Network/') || realPath.startsWith('/Volumes/Network/') || realPath.startsWith('/mnt/cifs/') || realPath.startsWith('/mnt/nfs/') || realPath.startsWith('/mnt/smb/') || realPath.startsWith('/mnt/network/')
  if (kind === 'sqlite' && cloudSync) policyFail('CLOUD_SQLITE_FORBIDDEN', 'Live SQLite/WAL files must not be placed in a cloud-synced directory')
  if (kind === 'sqlite' && network) policyFail('NETWORK_SQLITE_FORBIDDEN', 'Live SQLite/WAL files require a reliable local filesystem')
  if (kind === 'encrypted-backup' && options.encrypted !== true) policyFail('BACKUP_ENCRYPTION_REQUIRED', 'Cloud or network backup destinations require committed encrypted objects')
  return { path: path.resolve(filePath), realPath, cloudSync, network, kind }
}
export function assertBackupLayout(input: { backupDir: string, stagingDir: string }) {
  const backup = assertSqliteLocation(input.backupDir, { kind: 'encrypted-backup', encrypted: true })
  const staging = assertSqliteLocation(input.stagingDir, { kind: 'sqlite' })
  return { backup, staging }
}
export function inspectAtRestEncryption(input: { keyVaultMetadataEncrypted: boolean, databasePayloadEncryption?: 'encrypted' | 'unencrypted' | 'unknown', backupEncryption?: 'encrypted-recovery-package' | 'unencrypted' | 'unknown' }) {
  return {
    metadataEncryption: input.keyVaultMetadataEncrypted ? 'key-vault-encrypted' : 'unencrypted',
    databasePayloadEncryption: input.databasePayloadEncryption ?? 'unencrypted',
    backupEncryption: input.backupEncryption ?? 'encrypted-recovery-package',
  }
}

const AUDIT_DDL = `
CREATE TABLE IF NOT EXISTS ctx_audit_usage (class TEXT PRIMARY KEY,event_count INTEGER NOT NULL,byte_count INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS ctx_audit_events (id TEXT PRIMARY KEY,class TEXT NOT NULL,bytes INTEGER NOT NULL,at INTEGER NOT NULL,legal_hold INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX IF NOT EXISTS idx_audit_events_prune ON ctx_audit_events(legal_hold,class,at,id);
CREATE TABLE IF NOT EXISTS ctx_audit_hold (singleton INTEGER PRIMARY KEY CHECK(singleton=1),legal_hold INTEGER NOT NULL DEFAULT 0) STRICT;
INSERT OR IGNORE INTO ctx_audit_hold(singleton,legal_hold) VALUES(1,0);
`
type AuditClass = 'memory' | 'evidence' | 'decision' | 'revocation' | 'release'
type AuditInput = { class: AuditClass, bytes: number, at?: number, legalHold?: boolean, inTransaction?: boolean }

export class AuditCapacityController {
  readonly database: any
  readonly writer: any
  readonly maxBytes: number
  readonly maxEvents: number
  readonly softFraction: number
  readonly classQuotas: Record<string, number>
  constructor(options: { database: any, maxBytes?: number, maxEvents?: number, softFraction?: number, classQuotas?: Record<string, number>, writerId?: string, incarnationId?: string, leaseMs?: number, coordinator?: any }) {
    this.database = options.database
    this.maxBytes = options.maxBytes ?? 256 * 1024 * 1024
    this.maxEvents = options.maxEvents ?? 1_000_000
    this.softFraction = options.softFraction ?? 0.8
    this.classQuotas = options.classQuotas ?? {}
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1 || !Number.isSafeInteger(this.maxEvents) || this.maxEvents < 1 || !(this.softFraction > 0 && this.softFraction <= 1)) policyFail('AUDIT_POLICY_INVALID', 'Audit capacity policy is invalid')
    this.database.exec(AUDIT_DDL)
    this.writer = createLocalWriter({ database: this.database, role: 'audit', writerId: options.writerId, incarnationId: options.incarnationId, leaseMs: options.leaseMs, coordinator: options.coordinator, commands: {
      'audit.append': ({ payload }: { payload: any }) => this.recordNow(payload),
      'audit.legal-hold.set': ({ payload }: { payload: any }) => this.setLegalHoldNow(payload.value),
      'audit.prune': ({ payload }: { payload: any }) => this.pruneNow(payload.ids),
    } })
  }
  usage() {
    const rows = this.database.all('SELECT class,event_count,byte_count FROM ctx_audit_usage') as any[]
    return { eventCount: rows.reduce((sum, row) => sum + Number(row.event_count), 0), byteCount: rows.reduce((sum, row) => sum + Number(row.byte_count), 0), rows }
  }
  legalHold(): boolean { return Number(this.database.get('SELECT legal_hold FROM ctx_audit_hold WHERE singleton=1')?.legal_hold ?? 0) === 1 }
  evaluate(input: AuditInput) {
    const usage = this.usage(), hold = input.legalHold ?? this.legalHold()
    const classUsage = usage.rows.find(row => row.class === input.class)
    const classQuota = this.classQuotas[input.class]
    if (classQuota !== undefined && Number(classUsage?.byte_count ?? 0) + input.bytes > classQuota) return { allowed: false, code: 'AUDIT_CLASS_QUOTA_EXCEEDED', degraded: 'fail-closed' }
    if (usage.byteCount + input.bytes > this.maxBytes || usage.eventCount + 1 > this.maxEvents) return { allowed: false, code: hold ? 'AUDIT_LEGAL_HOLD' : 'AUDIT_CAPACITY_EXHAUSTED', degraded: 'fail-closed' }
    const soft = usage.byteCount + input.bytes >= this.maxBytes * this.softFraction || usage.eventCount + 1 >= this.maxEvents * this.softFraction
    return { allowed: true, degraded: hold ? 'legal-hold-retain' : soft ? 'soft-cap' : 'normal' }
  }
  record(input: AuditInput) {
    if (input.inTransaction === true) return this.recordNow(input)
    return this.writer.enqueueSync({ type: 'audit.append', scopeId: input.class, effect: { write: true, audit: true }, payload: input })
  }
  recordNow(input: AuditInput) {
    if (!Number.isSafeInteger(input.bytes) || input.bytes < 0 || input.bytes > this.maxBytes) policyFail('AUDIT_EVENT_INVALID', 'Audit event byte count is invalid')
    const decision = this.evaluate(input)
    if (!decision.allowed) policyFail(decision.code ?? 'AUDIT_CAPACITY_EXHAUSTED', 'Audit capacity requires a fail-closed decision')
    const at = input.at ?? Date.now()
    const legalHold = (input.legalHold ?? this.legalHold()) ? 1 : 0
    this.database.run('INSERT INTO ctx_audit_events(id,class,bytes,at,legal_hold) VALUES(?,?,?,?,?)', 'audit:' + randomUUID(), input.class, input.bytes, at, legalHold)
    this.database.run('INSERT INTO ctx_audit_usage(class,event_count,byte_count) VALUES(?,?,?) ON CONFLICT(class) DO UPDATE SET event_count=event_count+1,byte_count=byte_count+excluded.byte_count', input.class, 1, input.bytes)
    return decision
  }
  setLegalHold(value: boolean) { return this.writer.enqueueSync({ type: 'audit.legal-hold.set', scopeId: 'audit', effect: { write: true, audit: true }, payload: { value } }) }
  setLegalHoldNow(value: boolean) {
    this.database.run('UPDATE ctx_audit_hold SET legal_hold=? WHERE singleton=1', value === true ? 1 : 0)
    return { legalHold: value === true }
  }
  planPrune(limit = 100) {
    return (this.database.all("SELECT id FROM ctx_audit_events WHERE legal_hold=0 AND class IN ('memory','evidence') ORDER BY at,id LIMIT ?", Math.max(1, Math.min(1000, limit))) as any[]).map(row => row.id)
  }
  prune(ids: string[]) { return this.writer.enqueueSync({ type: 'audit.prune', scopeId: 'audit', effect: { write: true, audit: true }, payload: { ids } }) }
  pruneNow(ids: string[]) {
    if (this.legalHold()) policyFail('AUDIT_LEGAL_HOLD', 'Legal hold forbids pruning')
    let deleted = 0
    for (const id of ids.slice(0, 1000)) {
      const row = this.database.get("SELECT class,bytes FROM ctx_audit_events WHERE id=? AND legal_hold=0 AND class IN ('memory','evidence')", id)
      if (!row) continue
      this.database.run('DELETE FROM ctx_audit_events WHERE id=?', id)
      this.database.run('UPDATE ctx_audit_usage SET event_count=MAX(0,event_count-1),byte_count=MAX(0,byte_count-?) WHERE class=?', row.bytes, row.class)
      deleted++
    }
    return { deleted }
  }
  snapshot() { return { hold: this.legalHold(), ...this.usage() } }
  close() { return this.writer.close() }
}
