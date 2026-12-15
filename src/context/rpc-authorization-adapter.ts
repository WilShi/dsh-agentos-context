import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { jcs } from '../evidence/canonical.ts'
import type { EffectManifest } from '../evidence/effect.ts'
import {
  AuthorizationError,
  type DatabaseAdapter,
  type RouteGrant,
  type RouteGrantAuthority,
  type VerifiedPrincipal,
} from './authorization.ts'

/** Shared only by the trusted host-model wrapper; never read from RPC payloads. */
const routeEventContext = new AsyncLocalStorage<string>()

export function withRouteEventId<T>(eventId: string | undefined, work: () => T): T {
  return eventId ? routeEventContext.run(eventId, work) : work()
}

export function currentRouteEventId(): string | undefined {
  return routeEventContext.getStore()
}

export function routeEventFields(eventId?: string) {
  return eventId ? { routeEventId: eventId, requestId: eventId, idempotencyKey: eventId } : {}
}

/**
 * Host distillers predate route ids and drop unknown options. Wrapping only the
 * host LLM seam adds provider idempotency fields without changing no-event calls.
 */
export function withRouteEventLlm<T extends { stream(options: Record<string, unknown>): AsyncIterable<unknown> }>(llm: T): T
export function withRouteEventLlm<T extends { stream(options: Record<string, unknown>): AsyncIterable<unknown> }>(llm: T | undefined): T | undefined
export function withRouteEventLlm<T extends { stream(options: Record<string, unknown>): AsyncIterable<unknown> }>(llm: T | undefined): T | undefined {
  if (!llm) return llm
  return Object.create(llm, {
    stream: {
      value(options: Record<string, unknown>) {
        const eventId = currentRouteEventId()
        const explicit = typeof options.routeEventId === 'string' ? options.routeEventId : undefined
        const id = eventId ?? explicit
        return llm.stream(id ? { ...options, ...routeEventFields(id) } : options)
      },
    },
  }) as T
}

export type RouteExecutionState = 'reserved' | 'succeeded' | 'failed' | 'reconcile_required'
export type TerminalRouteOutcome = 'succeeded' | 'failed'
export type RouteOutcome = TerminalRouteOutcome | 'unknown'

export class RouteOutcomeUnknownError extends AuthorizationError {
  readonly eventId: string
  constructor(eventId: string) {
    super('ROUTE_OUTCOME_UNKNOWN')
    this.name = 'RouteOutcomeUnknownError'
    this.eventId = eventId
  }
}

export class RouteExecutionConflictError extends AuthorizationError {
  readonly eventId: string
  constructor(eventId: string) {
    super('ROUTE_EXECUTION_CONFLICT')
    this.name = 'RouteExecutionConflictError'
    this.eventId = eventId
  }
}

export interface RouteExecutionEvent {
  eventId: string
  nonce: string
  kind: string
  state: RouteExecutionState
  outboxStatus: string
  cursor: number
  result?: unknown
  errorCode?: string
  updatedAt?: number
  manifest: EffectManifest
  payloadDigest: string
}

export interface RouteReservationInput {
  grant?: string | RouteGrant
  routeGrant?: string | RouteGrant
  principal: VerifiedPrincipal
  payload: unknown
  manifest: EffectManifest
  scopeId?: string
  endpoint?: string
}

export interface RouteDispatchInput {
  eventId: string
  routeEventId: string
  requestId: string
  idempotencyKey: string
}

export interface RouteExecuteInput extends RouteReservationInput {
  execute: (event: RouteDispatchInput) => unknown | Promise<unknown>
}

export interface RouteReconciliationInput {
  eventId: string
  nonce: string
  kind: string
  manifest: EffectManifest
  payloadDigest: string
}

export interface RpcAuthorizationAdapterOptions {
  database: DatabaseAdapter
  authority: RouteGrantAuthority
  now?: () => number
  verifySignature?: (grant: RouteGrant) => boolean
  classifyError?: (error: unknown, event: RouteExecutionEvent) => RouteOutcome
  classifyResult?: (result: unknown, event: RouteExecutionEvent) => RouteOutcome
  reconciler?: (event: RouteReconciliationInput) => Promise<{ outcome: RouteOutcome, result?: unknown, errorCode?: string } | undefined>
  policies?: Record<string, string>
  policyForPrincipal?: (principal: VerifiedPrincipal, effect: EffectManifest['effects'][number]) => string | undefined
  providerForEffect?: (effect: EffectManifest['effects'][number]) => { provider: string, model: string }
  autoIssue?: boolean
}

function get(db: DatabaseAdapter, sql: string, ...params: unknown[]) {
  if (db.get) return db.get(sql, ...params)
  if (db.prepare) return db.prepare(sql).get(...params)
  throw new TypeError('SQLite get is required')
}
function all(db: DatabaseAdapter, sql: string, ...params: unknown[]) {
  if (db.all) return db.all(sql, ...params)
  if (db.prepare) return db.prepare(sql).all(...params)
  throw new TypeError('SQLite all is required')
}
function run(db: DatabaseAdapter, sql: string, ...params: unknown[]) {
  if (db.run) return db.run(sql, ...params)
  if (db.prepare) return db.prepare(sql).run(...params)
  throw new TypeError('SQLite run is required')
}
function transaction<T>(db: DatabaseAdapter, work: () => T): T {
  if (db.transaction) {
    const value = db.transaction(work)
    return (typeof value === 'function' ? (value as () => T)() : value) as T
  }
  if (!db.exec) throw new TypeError('SQLite transaction is required')
  db.exec('BEGIN IMMEDIATE')
  try { const value = work(); db.exec('COMMIT'); return value }
  catch (error) { try { db.exec('ROLLBACK') } catch { /* preserve outcome */ } throw error }
}
function parse(value: unknown): Record<string, unknown> {
  try {
    const row = JSON.parse(String(value ?? 'null'))
    return row && typeof row === 'object' && !Array.isArray(row) ? row : {}
  } catch { return {} }
}
function safeCode(error: unknown): string {
  const code = (error as { code?: unknown })?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/u.test(code) ? code : 'ROUTE_EXECUTION_FAILED'
}
function timestamp(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined
}

const TERMINAL_ERROR_CODES = new Set([
  'INVALID_INPUT', 'KEY_INVALID', 'NO_PERMISSION', 'DISTILL_KEY_INVALID', 'DISTILL_NO_PERMISSION',
  'DISTILL_UPSTREAM', 'DISTILL_MAX_TOKENS', 'ANSWER_FORMAT_INVALID', 'JUDGE_FORMAT_INVALID',
  'PROVIDER_REJECTED', 'ROUTE_EXECUTION_FAILED',
])

function defaultErrorOutcome(error: unknown): RouteOutcome {
  const explicit = (error as { routeOutcome?: unknown })?.routeOutcome
  if (explicit === 'failed' || explicit === 'unknown' || explicit === 'succeeded') return explicit === 'succeeded' ? 'failed' : explicit
  // A transport error after reservation is ambiguous: the provider may have
  // accepted the request. Only explicit terminal errors are safe failures.
  return TERMINAL_ERROR_CODES.has(safeCode(error)) ? 'failed' : 'unknown'
}

function defaultResultOutcome(result: unknown, endpoint?: string): RouteOutcome {
  if (endpoint === 'verify-key' && result && typeof result === 'object' && !Array.isArray(result)) {
    const row = result as Record<string, unknown>
    if (row.ok === true) return 'succeeded'
    if (row.code === 'NETWORK') return 'unknown'
    return 'failed'
  }
  return 'succeeded'
}

function eventFromRow(row: Record<string, any>): RouteExecutionEvent {
  const body = parse(row.result_json)
  const state = ['reserved','succeeded','failed','reconcile_required'].includes(String(body.state))
    ? body.state as RouteExecutionState : 'reconcile_required'
  return {
    eventId: String(row.event_id), nonce: String(row.nonce), kind: String(row.kind), state,
    outboxStatus: String(row.status), cursor: state === 'succeeded' || state === 'failed' ? 1 : 0,
    ...(Object.hasOwn(body, 'result') ? { result: body.result } : {}),
    ...(typeof body.errorCode === 'string' ? { errorCode: body.errorCode } : {}),
    ...(timestamp(body.updatedAt) !== undefined ? { updatedAt: timestamp(body.updatedAt) } : {}),
    manifest: parse(row.manifest_json) as unknown as EffectManifest,
    payloadDigest: String(row.payload_digest),
  }
}

export function createRpcAuthorizationAdapter(options: RpcAuthorizationAdapterOptions) {
  const database = options.database
  const authority = options.authority
  const now = options.now ?? Date.now
  const time = () => {
    const value = now()
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Invalid route execution clock')
    return value
  }
  const readEvent = (eventId: string): RouteExecutionEvent => {
    const row = get(database, 'SELECT * FROM ctx_rpc_route_outbox WHERE event_id=?', eventId)
    if (!row) throw new AuthorizationError('ROUTE_GRANT_NOT_FOUND', 'eventId')
    return eventFromRow(row)
  }
  const listEvents = () => (all(database, 'SELECT * FROM ctx_rpc_route_outbox ORDER BY seq') as Record<string, any>[]).map(eventFromRow)

  function auditTransition(event: RouteExecutionEvent, kind: string, at: number, errorCode?: string) {
    const previous = get(database, "SELECT principal_digest,action,scope_id FROM ctx_rpc_authorization_audit WHERE grant_nonce=? AND kind='RouteGrantConsumed' ORDER BY seq DESC LIMIT 1", event.nonce)
    run(database, `INSERT INTO ctx_rpc_authorization_audit(
      event_id,kind,at,principal_digest,action,scope_id,grant_nonce,manifest_hash,payload_digest,error_code,details_json
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, 'audit:' + randomUUID(), kind, at, previous?.principal_digest ?? '', previous?.action ?? event.kind,
      previous?.scope_id ?? null, event.nonce, event.manifest.manifest_hash, event.payloadDigest, errorCode ?? null,
      jcs({ eventId: event.eventId, cursor: kind === 'RouteExecutionReconcileRequired' ? 0 : 1 }))
  }

  function settle(eventId: string, outcome: RouteOutcome, detail: { result?: unknown, errorCode?: string } = {}): RouteExecutionEvent {
    return transaction(database, () => {
      const current = readEvent(eventId)
      const nextState: RouteExecutionState = outcome === 'unknown' ? 'reconcile_required' : outcome
      if (current.state === nextState && nextState === 'reconcile_required') return current
      if ((current.state === 'succeeded' || current.state === 'failed') && current.state !== nextState) {
        throw new RouteExecutionConflictError(eventId)
      }
      if (current.state === nextState) return current
      const at = time()
      const cursor = nextState === 'succeeded' || nextState === 'failed' ? 1 : 0
      const body = {
        state: nextState, cursor, updatedAt: at,
        ...(nextState === 'succeeded' ? { result: detail.result === undefined ? null : detail.result } : {}),
        ...(nextState === 'failed' ? { errorCode: detail.errorCode ?? 'ROUTE_EXECUTION_FAILED' } : {}),
        ...(nextState === 'reconcile_required' ? { errorCode: detail.errorCode ?? 'ROUTE_RECONCILIATION_REQUIRED' } : {}),
      }
      const status = nextState === 'succeeded' || nextState === 'failed' ? 'completed' : 'pending'
      const previousJson = String(get(database, 'SELECT result_json FROM ctx_rpc_route_outbox WHERE event_id=?', eventId).result_json)
      const changed = run(database, `UPDATE ctx_rpc_route_outbox SET status=?,result_json=? WHERE event_id=? AND result_json=?`,
        status, jcs(body), eventId, previousJson)
      if (Number(changed?.changes ?? 0) !== 1) throw new RouteExecutionConflictError(eventId)
      auditTransition(current, nextState === 'succeeded' ? 'RouteExecutionSucceeded'
        : nextState === 'failed' ? 'RouteExecutionFailed' : 'RouteExecutionReconcileRequired', at, detail.errorCode)
      return readEvent(eventId)
    })
  }

  async function reserve(input: RouteReservationInput) {
    const grant = input.grant ?? input.routeGrant
    if (!grant) throw new AuthorizationError('ROUTE_GRANT_REQUIRED', 'routeGrant')
    const receipt = authority.consume({
      grant, principal: input.principal, payload: input.payload, manifest: input.manifest,
      scopeId: input.scopeId, action: input.endpoint, now: time(), verifySignature: options.verifySignature,
      mutation: () => ({ state: 'reserved' as const, cursor: 0 }),
    })
    return { eventId: receipt.eventId, grant: receipt.grant }
  }

  async function dispatch(reservation: { eventId: string }, execute: RouteExecuteInput['execute']) {
    const { eventId } = reservation
    let event = readEvent(eventId)
    if (event.state !== 'reserved') throw new AuthorizationError('ROUTE_RECONCILIATION_REQUIRED', 'eventId')
    let result: unknown
    try {
      result = await withRouteEventId(eventId, () => execute({ eventId, routeEventId: eventId, requestId: eventId, idempotencyKey: eventId }))
    } catch (error) {
      event = readEvent(eventId)
      const outcome = options.classifyError?.(error, event) ?? defaultErrorOutcome(error)
      if (outcome === 'succeeded') {
        settle(eventId, 'failed', { errorCode: 'ROUTE_EXECUTION_CONFLICT' })
        throw new RouteExecutionConflictError(eventId)
      }
      settle(eventId, outcome, { errorCode: safeCode(error) })
      if (outcome === 'unknown') throw new RouteOutcomeUnknownError(eventId)
      throw error
    }
    event = readEvent(eventId)
    const endpoint = event.kind.replace(/^agentos-context\./u, '').replaceAll('.', '/')
    const outcome = options.classifyResult?.(result, event) ?? defaultResultOutcome(result, endpoint)
    if (outcome === 'unknown') {
      settle(eventId, 'unknown', { errorCode: 'ROUTE_RECONCILIATION_REQUIRED' })
      throw new RouteOutcomeUnknownError(eventId)
    }
    settle(eventId, outcome, { result, errorCode: outcome === 'failed' ? safeCode(result) : undefined })
    return result
  }

  async function issueGrant(input: RouteReservationInput & { destination?: unknown }) {
    if (options.autoIssue === false) throw new AuthorizationError('ROUTE_GRANT_REQUIRED', 'routeGrant')
    const effect = input.manifest.effects[0]
    const policyId = options.policyForPrincipal?.(input.principal, effect) ?? options.policies?.[effect.tool]
    if (!policyId) throw new AuthorizationError('ROUTE_POLICY_REQUIRED', 'policyId')
    if (input.destination !== undefined && jcs(input.destination) !== jcs(effect.destination)) throw new AuthorizationError('ROUTE_DESTINATION_MISMATCH', 'destination')
    const route = options.providerForEffect?.(effect)
    if (!route?.provider || !route.model) throw new AuthorizationError('ROUTE_GRANT_REQUIRED', 'provider')
    return authority.issueGrant({ policyId, principal: input.principal, payload: input.payload, manifest: input.manifest, destination: effect.destination, provider: route.provider, model: route.model })
  }

  async function execute(input: RouteExecuteInput) {
    const effect = input.manifest.effects[0]
    if (effect?.external_effect === 'none' && (!['local', 'none'].includes(effect.destination.kind) || effect.sync_reachable)) throw new AuthorizationError('ROUTE_DESTINATION_FORBIDDEN', 'destination')
    if (effect?.external_effect === 'none') return input.execute({
      eventId: '', routeEventId: '', requestId: '', idempotencyKey: '',
    })
    const reservation = await reserve(input)
    return dispatch(reservation, input.execute)
  }

  async function recover(reconciler = options.reconciler) {
    const events = listEvents().filter(event => event.state === 'reserved' || event.state === 'reconcile_required')
    const recovered: RouteExecutionEvent[] = []
    for (const event of events) {
      const pending = settle(event.eventId, 'unknown', { errorCode: 'ROUTE_RECONCILIATION_REQUIRED' })
      if (!reconciler) { recovered.push(pending); continue }
      try {
        const proof = await reconciler({
          eventId: pending.eventId, nonce: pending.nonce, kind: pending.kind,
          manifest: pending.manifest, payloadDigest: pending.payloadDigest,
        })
        if (!proof || proof.outcome === 'unknown') { recovered.push(pending); continue }
        recovered.push(settle(pending.eventId, proof.outcome, proof))
      } catch {
        // Reconciliation itself is not proof. Never retry the original dispatch
        // or advance the cursor when the provider cannot be queried.
        recovered.push(readEvent(pending.eventId))
      }
    }
    return recovered
  }

  return { execute, issueGrant, reserve, dispatch, settle, recover, readEvent, listEvents }
}

export type RpcAuthorizationAdapter = ReturnType<typeof createRpcAuthorizationAdapter>
