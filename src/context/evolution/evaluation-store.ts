import { createLocalWriter } from '../local-writer.js'
import { ContextError } from '../errors.js'
import { assertCondition, assertNotExpired, clone, sha256Canonical, snapshot, text, uint } from './common.ts'
import { validateEvaluationGrant, type EvaluationBudget, type EvaluationConsumption, type EvaluationGrant, type EvaluationUsage } from './evaluation.ts'

const USAGE_KEYS = ['token_count', 'cost_micros', 'wall_clock_ms'] as const
const DDL = `
CREATE TABLE IF NOT EXISTS ctx_eval_grants (
  grant_id TEXT PRIMARY KEY,
  grant_json TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_eval_calls (
  call_id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  outbox_id TEXT NOT NULL,
  binding_digest TEXT NOT NULL,
  reserve_json TEXT NOT NULL,
  consumed_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('committed','succeeded','failed','unknown'))
) STRICT;
CREATE INDEX IF NOT EXISTS idx_eval_calls_grant ON ctx_eval_calls(grant_id,consumed_at,call_id);
`

type ConsumeInput = Parameters<import('./evaluation.ts').EvaluationLedger['consume']>[0]
type ReconcileInput = Parameters<import('./evaluation.ts').EvaluationLedger['reconcile']>[0]
type Row = Record<string, any>

class EvaluationDomainError extends ContextError {
  constructor(code: string, message: string, details?: unknown) {
    super('INVALID_INPUT')
    this.name = 'EvaluationError'
    this.message = message
    Object.defineProperty(this, 'code', { value: code, writable: true, enumerable: true, configurable: true })
    if (details !== undefined) Object.defineProperty(this, 'details', { value: details, enumerable: true })
  }
}
function domainError(error: any): EvaluationDomainError {
  if (error instanceof EvaluationDomainError) return error
  return new EvaluationDomainError(typeof error?.code === 'string' ? error.code : 'EVALUATION_FAILED', typeof error?.message === 'string' ? error.message : 'Evaluation failed', error?.details)
}

function grantFromRow(row: Row | undefined): EvaluationGrant {
  assertCondition(row, 'GRANT_NOT_FOUND', 'EvaluationGrant is not registered by the trusted control plane')
  return JSON.parse(row.grant_json) as EvaluationGrant
}
function publicCall(row: Row): EvaluationConsumption {
  return snapshot({ call_id: row.call_id, grant_id: row.grant_id, outbox_id: row.outbox_id, binding_digest: row.binding_digest, reserved: JSON.parse(row.reserve_json), consumed_at: row.consumed_at, status: row.status })
}

export class PersistentEvaluationLedger {
  readonly database: any
  readonly writer: any
  readonly ownsWriter = true

  constructor(options: { database: any, writerId?: string, incarnationId?: string, leaseMs?: number, coordinator?: any }) {
    this.database = options.database
    this.database.exec(DDL)
    const commands = {
      'evaluation.grant.issue': ({ payload }: { payload: any }) => this.issueNow(payload.grant),
      'evaluation.consume': ({ payload }: { payload: any }) => this.consumeNow(payload),
      'evaluation.reconcile': ({ payload }: { payload: any }) => this.reconcileNow(payload),
      'evaluation.revoke': ({ payload }: { payload: any }) => this.revokeNow(payload.grantId),
    }
    this.writer = createLocalWriter({ database: this.database, commands, role: 'evaluation', writerId: options.writerId, incarnationId: options.incarnationId, leaseMs: options.leaseMs, coordinator: options.coordinator })
  }

  dispatch(type: string, payload: unknown, scopeId: string) {
    return this.writer.enqueueSync({ type, scopeId, effect: { write: true, evaluation: true }, payload })
  }
  issue(grant: EvaluationGrant): void { this.dispatch('evaluation.grant.issue', { grant }, grant.grant_id) }
  issueNow(grant: EvaluationGrant): { ok: true } {
    try {
      validateEvaluationGrant(grant)
      assertCondition(!this.database.get('SELECT grant_id FROM ctx_eval_grants WHERE grant_id=?', grant.grant_id), 'GRANT_ID_REPLAY', 'EvaluationGrant ids are unique')
      this.database.run('INSERT INTO ctx_eval_grants(grant_id,grant_json,revoked) VALUES(?,?,0)', grant.grant_id, JSON.stringify(clone(grant)))
      return { ok: true }
    } catch (error) { throw domainError(error) }
  }
  revoke(grantId: string): void { this.dispatch('evaluation.revoke', { grantId }, grantId) }
  revokeNow(grantId: string): { ok: true } {
    try {
      grantFromRow(this.database.get('SELECT * FROM ctx_eval_grants WHERE grant_id=?', grantId))
      this.database.run('UPDATE ctx_eval_grants SET revoked=1 WHERE grant_id=?', grantId)
      return { ok: true }
    } catch (error) { throw domainError(error) }
  }
  consume(input: ConsumeInput): EvaluationConsumption { return this.dispatch('evaluation.consume', input, input.grant_id) }
  consumeNow(input: ConsumeInput): EvaluationConsumption {
    try {
    const row = this.database.get('SELECT * FROM ctx_eval_grants WHERE grant_id=?', input.grant_id)
    const grant = grantFromRow(row)
    text(input.call_id, 'call_id')
    assertCondition(!this.database.get('SELECT call_id FROM ctx_eval_calls WHERE call_id=?', input.call_id), 'EVALUATION_CALL_REPLAY', 'A call identity cannot be replayed')
    assertCondition(row.revoked !== 1, 'GRANT_REVOKED', 'EvaluationGrant is revoked')
    assertNotExpired(grant.not_after, input.now)
    for (const [field, expected] of [['dataset_manifest_hash', input.dataset_manifest_hash], ['retained_task_family_hash', input.retained_task_family_hash], ['boundary', input.boundary], ['model', input.model], ['retention', input.retention]] as Array<[keyof EvaluationGrant, unknown]>) {
      assertCondition(grant[field] === expected, 'GRANT_BINDING_MISMATCH', 'Evaluation request does not match ' + field)
    }
    assertCondition(sha256Canonical(grant.endpoint) === sha256Canonical(input.endpoint), 'GRANT_BINDING_MISMATCH', 'Evaluation endpoint differs from the grant')
    for (const key of USAGE_KEYS) uint(input.reserve[key], 'reserve.' + key, 1)
    const calls = this.database.all('SELECT reserve_json FROM ctx_eval_calls WHERE grant_id=?', grant.grant_id) as Row[]
    const used = { call_count: calls.length, token_count: 0, cost_micros: 0, wall_clock_ms: 0 }
    for (const call of calls) {
      const reserve = JSON.parse(call.reserve_json)
      for (const key of USAGE_KEYS) used[key] += Number(reserve[key] ?? 0)
    }
    assertCondition(used.call_count < grant.budget.call_count, 'EVALUATION_BUDGET_EXHAUSTED', 'Evaluation call budget exhausted')
    for (const key of USAGE_KEYS) assertCondition(used[key] + input.reserve[key] <= grant.budget[key], 'EVALUATION_BUDGET_EXHAUSTED', 'Evaluation ' + key + ' budget exhausted')
    const bindingDigest = sha256Canonical({ grant_hash: grant.grant_hash, call_id: input.call_id, dataset_manifest_hash: input.dataset_manifest_hash, retained_task_family_hash: input.retained_task_family_hash, endpoint: input.endpoint, model: input.model, reserve: input.reserve })
    const receipt: EvaluationConsumption = {
      call_id: input.call_id, grant_id: grant.grant_id,
      outbox_id: sha256Canonical({ domain: 'evaluation-outbox/v1', grant_id: grant.grant_id, call_id: input.call_id }),
      binding_digest: bindingDigest, reserved: clone(input.reserve), consumed_at: input.now, status: 'committed',
    }
    this.database.run('INSERT INTO ctx_eval_calls(call_id,grant_id,outbox_id,binding_digest,reserve_json,consumed_at,status) VALUES(?,?,?,?,?,?,?)', receipt.call_id, receipt.grant_id, receipt.outbox_id, receipt.binding_digest, JSON.stringify(receipt.reserved), receipt.consumed_at, receipt.status)
    return snapshot(receipt)
    } catch (error) { throw domainError(error) }
  }
  reconcile(input: ReconcileInput): EvaluationConsumption { return this.dispatch('evaluation.reconcile', input, input.grant_id) }
  reconcileNow(input: ReconcileInput): EvaluationConsumption {
    try {
    const row = this.database.get('SELECT * FROM ctx_eval_calls WHERE call_id=? AND grant_id=?', input.call_id, input.grant_id)
    assertCondition(row, 'EVALUATION_CALL_NOT_FOUND', 'Cannot reconcile an unknown call')
    assertCondition(row.status === 'committed' || row.status === 'unknown', 'EVALUATION_CALL_TERMINAL', 'A terminal call cannot be reopened or retried for a refund')
    const reserved = JSON.parse(row.reserve_json)
    if (input.actual) for (const key of USAGE_KEYS) assertCondition(input.actual[key] <= reserved[key], 'EVALUATION_USAGE_EXCEEDED', 'Actual usage exceeded the atomic reservation; no refund or replay is permitted')
    this.database.run('UPDATE ctx_eval_calls SET status=? WHERE call_id=? AND grant_id=?', input.status, input.call_id, input.grant_id)
    return publicCall(this.database.get('SELECT * FROM ctx_eval_calls WHERE call_id=? AND grant_id=?', input.call_id, input.grant_id))
    } catch (error) { throw domainError(error) }
  }
  remaining(grantId: string): EvaluationBudget {
    const grant = grantFromRow(this.database.get('SELECT * FROM ctx_eval_grants WHERE grant_id=?', grantId))
    const calls = this.database.all('SELECT reserve_json FROM ctx_eval_calls WHERE grant_id=?', grantId) as Row[]
    const used = { call_count: calls.length, token_count: 0, cost_micros: 0, wall_clock_ms: 0 }
    for (const call of calls) {
      const reserve = JSON.parse(call.reserve_json)
      for (const key of USAGE_KEYS) used[key] += Number(reserve[key] ?? 0)
    }
    return snapshot({ call_count: grant.budget.call_count - used.call_count, token_count: grant.budget.token_count - used.token_count, cost_micros: grant.budget.cost_micros - used.cost_micros, wall_clock_ms: grant.budget.wall_clock_ms - used.wall_clock_ms })
  }
  outbox(): EvaluationConsumption[] {
    return (this.database.all('SELECT * FROM ctx_eval_calls ORDER BY consumed_at,call_id') as Row[]).map(publicCall)
  }
  async close(): Promise<void> { await this.writer.close() }
}
