import { randomUUID } from 'node:crypto'
import { ContextError } from './errors.js'
import { GLOBAL_SCOPE_ID } from './scope.js'
import {
  jcs,
  sha256Canonical,
  withoutField,
  type ResourceScope,
} from '../evidence/canonical.ts'
import {
  sealEffectManifest,
  tupleHash,
  validateEffectManifest,
  zeroResource,
  type Destination,
  type EffectManifest,
  type EffectTuple,
} from '../evidence/effect.ts'

/** Public, sanitized authorization failures. No payload or SQL text is exposed. */
export const AUTHORIZATION_ERROR_MESSAGES = Object.freeze({
  UNAUTHENTICATED: '需要已认证的调用身份。',
  PRINCIPAL_UNVERIFIED: '调用身份未通过验证。',
  PRINCIPAL_EXPIRED: '调用身份已过期。',
  ACTION_FORBIDDEN: '当前身份不能执行此操作。',
  SCOPE_FORBIDDEN: '当前身份不能访问此范围。',
  WRITE_FORBIDDEN: '当前身份没有写入能力。',
  UNKNOWN_EFFECT: '调用了未登记或无法验证的效果。',
  EFFECT_AUDIT_FAILED: '效果审计未能完成。',
  ROUTE_POLICY_REQUIRED: '缺少匹配的常设路由授权。',
  ROUTE_POLICY_FORBIDDEN: '实际路由超出常设授权。',
  ROUTE_DESTINATION_FORBIDDEN: '实际目的地不在常设授权内。',
  ROUTE_DESTINATION_MISMATCH: '实际目的地与效果清单不一致。',
  ROUTE_GRANT_REQUIRED: '此调用需要单次路由授权。',
  ROUTE_GRANT_INVALID: '单次路由授权无效。',
  ROUTE_GRANT_NOT_FOUND: '单次路由授权不存在。',
  ROUTE_GRANT_REPLAY: '单次路由授权已消费，不能重放。',
  ROUTE_GRANT_EXPIRED: '单次路由授权已过期。',
  ROUTE_GRANT_REVOKED: '单次路由授权已撤销。',
  ROUTE_GRANT_REPLACED: '单次路由授权已被替代。',
  ROUTE_PAYLOAD_MISMATCH: '载荷与单次路由授权不匹配。',
  ROUTE_PRINCIPAL_MISMATCH: '调用身份与单次路由授权不匹配。',
  ROUTE_BUDGET_EXCEEDED: '路由调用预算不足。',
  ROUTE_SIGNATURE_REQUIRED: '路由签名无法由可信验证器验证。',
  ROUTE_ATOMIC_EXECUTOR_REQUIRED: '路由效果需要原子执行器。',
  ROUTE_OUTCOME_UNKNOWN: '远程效果结果未知，必须对账后才能继续。',
  ROUTE_EXECUTION_CONFLICT: '远程效果终态冲突，已停止对账。',
  ROUTE_RECONCILIATION_REQUIRED: '远程效果必须先完成对账。',
  ROUTE_GRANT_CONSUMPTION_FAILED: '单次路由授权消费未提交。',
})

export type AuthorizationErrorCode = keyof typeof AUTHORIZATION_ERROR_MESSAGES
export type AuthorizationCategory = 'authentication' | 'authorization' | 'effect' | 'route' | 'replay' | 'budget'

const CATEGORY: Record<string, AuthorizationCategory> = {
  UNAUTHENTICATED: 'authentication', PRINCIPAL_UNVERIFIED: 'authentication', PRINCIPAL_EXPIRED: 'authentication',
  ACTION_FORBIDDEN: 'authorization', SCOPE_FORBIDDEN: 'authorization', WRITE_FORBIDDEN: 'authorization',
  UNKNOWN_EFFECT: 'effect', EFFECT_AUDIT_FAILED: 'effect', ROUTE_GRANT_REPLAY: 'replay',
  ROUTE_GRANT_REPLACED: 'replay', ROUTE_BUDGET_EXCEEDED: 'budget',
}

export class AuthorizationError extends ContextError {
  readonly code: AuthorizationErrorCode
  readonly category: AuthorizationCategory
  readonly status: number

  constructor(code: AuthorizationErrorCode, field?: string) {
    // ContextError preserves this subclass through the existing SQLite safeError boundary.
    super('STORE_FAILURE')
    this.message = AUTHORIZATION_ERROR_MESSAGES[code]
    this.name = 'AuthorizationError'
    this.code = code
    this.category = CATEGORY[code] ?? (code.startsWith('ROUTE_') ? 'route' : 'authorization')
    this.status = this.category === 'authentication' ? 401 : this.category === 'authorization' ? 403
      : this.category === 'replay' || this.category === 'budget' ? 409 : 400
    if (field) this.field = field
  }
}

export function authorizationError(code: AuthorizationErrorCode, field?: string): never {
  throw new AuthorizationError(code, field)
}

/** Connection RPC and legacy oc_* bridges both retain code/message/details. */
export function safeAuthorizationError(error: unknown) {
  const candidate = error as { code?: unknown, field?: unknown, category?: unknown }
  const code = typeof candidate?.code === 'string' && Object.hasOwn(AUTHORIZATION_ERROR_MESSAGES, candidate.code)
    ? candidate.code as AuthorizationErrorCode : 'ROUTE_GRANT_INVALID'
  const category = CATEGORY[code] ?? (code.startsWith('ROUTE_') ? 'route' : 'authorization')
  return {
    code,
    message: AUTHORIZATION_ERROR_MESSAGES[code],
    details: {
      causeCode: code,
      category,
      ...(typeof candidate?.field === 'string' && /^[\w.[\]-]{1,100}$/u.test(candidate.field) ? { field: candidate.field } : {}),
    },
  }
}

/** Flat adapter for the older oc_* HTTP facade, without changing RPC result DTOs. */
export function toLegacyOcAuthorizationError(error: unknown) {
  const safe = safeAuthorizationError(error)
  return { ok: false as const, code: safe.code, message: safe.message, ...(safe.details.field ? { field: safe.details.field } : {}) }
}

export interface VerifiedPrincipal {
  readonly issuer: string
  readonly subject: string
  readonly deviceId: string
  readonly audience: string
  readonly sessionId: string
  readonly scopeIds: readonly string[]
  readonly externalScopeIds: readonly string[]
  readonly capabilities: readonly string[]
  readonly notAfter: number | null
  readonly legacy: boolean
}

const VERIFIED = new WeakSet<object>()
const TRANSPORT = new WeakMap<AbortSignal, { principal: VerifiedPrincipal | null, transportKind: string, request?: Request }>()

function text(value: unknown, field: string, fallback = ''): string {
  const result = value === undefined ? fallback : value
  if (typeof result !== 'string' || !result.trim() || result.length > 512 || /[\u0000-\u001f]/u.test(result)) {
    authorizationError('PRINCIPAL_UNVERIFIED', field)
  }
  return result.normalize('NFC')
}

function strings(value: unknown, field: string): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 256 || value.some(row => typeof row !== 'string' || !row || row.length > 512)) {
    authorizationError('PRINCIPAL_UNVERIFIED', field)
  }
  const normalized = value.map(row => (row as string).normalize('NFC'))
  if (new Set(normalized).size !== normalized.length) authorizationError('PRINCIPAL_UNVERIFIED', field)
  return Object.freeze(normalized.sort())
}

function brandPrincipal(input: Record<string, unknown>): VerifiedPrincipal {
  if (input.verified === false) authorizationError('PRINCIPAL_UNVERIFIED')
  const notAfterValue = input.notAfter ?? input.not_after ?? null
  if (notAfterValue !== null && (!Number.isSafeInteger(notAfterValue) || (notAfterValue as number) < 0)) {
    authorizationError('PRINCIPAL_UNVERIFIED', 'notAfter')
  }
  const principal: VerifiedPrincipal = Object.freeze({
    issuer: text(input.issuer, 'issuer'),
    subject: text(input.subject, 'subject'),
    deviceId: text(input.deviceId ?? input.device_id, 'deviceId'),
    audience: text(input.audience, 'audience'),
    sessionId: text(input.sessionId ?? input.session_id, 'sessionId'),
    scopeIds: strings(input.scopeIds ?? input.scope_ids ?? input.authorizedScopeIds, 'scopeIds'),
    externalScopeIds: strings(input.externalScopeIds ?? input.external_scope_ids, 'externalScopeIds'),
    capabilities: strings(input.capabilities, 'capabilities'),
    notAfter: notAfterValue as number | null,
    legacy: input.legacy === true,
  })
  VERIFIED.add(principal)
  return principal
}

/**
 * Converts an authenticated session object supplied by the host session registry.
 * Request payloads are deliberately not accepted by this function.
 */
export function principalFromAuthenticatedSession(session: unknown, defaults: Record<string, unknown> = {}): VerifiedPrincipal {
  if (!session || typeof session !== 'object' || Array.isArray(session)) authorizationError('UNAUTHENTICATED')
  const row = session as Record<string, unknown>
  const nested = row.principal && typeof row.principal === 'object' && !Array.isArray(row.principal)
    ? row.principal as Record<string, unknown> : row.auth && typeof row.auth === 'object' && !Array.isArray(row.auth)
      ? row.auth as Record<string, unknown> : row
  const sessionId = typeof row.id === 'string' ? row.id : typeof row.sessionId === 'string' ? row.sessionId : ''
  return brandPrincipal({
    issuer: 'authenticated-session', subject: sessionId, deviceId: 'host-session', audience: 'agentos-context',
    ...defaults, ...nested, sessionId: nested.sessionId ?? nested.session_id ?? sessionId,
  })
}

export interface PrincipalVerificationInput {
  verifier: (input: {
    request?: Request, transport?: unknown, session?: unknown, endpoint?: string,
    payload?: unknown, signal?: AbortSignal,
  }) => unknown | Promise<unknown>
  request?: Request
  transport?: unknown
  session?: unknown
  endpoint?: string
  payload?: unknown
  signal?: AbortSignal
}

/** The only general-purpose way to brand a principal: run an injected verifier. */
export async function verifyRpcPrincipal(input: PrincipalVerificationInput): Promise<VerifiedPrincipal> {
  if (typeof input.verifier !== 'function') authorizationError('UNAUTHENTICATED')
  let value: unknown
  try {
    value = await input.verifier({
      request: input.request, transport: input.transport, session: input.session,
      endpoint: input.endpoint, payload: input.payload, signal: input.signal,
    })
  } catch (error) {
    if (error instanceof AuthorizationError) throw error
    authorizationError('UNAUTHENTICATED')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) authorizationError('UNAUTHENTICATED')
  const record = value as Record<string, unknown>
  if (record.session) return principalFromAuthenticatedSession(record.session)
  if (record.principal && typeof record.principal === 'object' && !Array.isArray(record.principal)) {
    return brandPrincipal(record.principal as Record<string, unknown>)
  }
  if (record.id && !record.subject && !record.issuer) return principalFromAuthenticatedSession(record)
  return brandPrincipal(record)
}

export function isVerifiedPrincipal(value: unknown): value is VerifiedPrincipal {
  return !!value && typeof value === 'object' && VERIFIED.has(value as object)
}

export function assertVerifiedPrincipal(value: unknown, now = Date.now()): VerifiedPrincipal {
  if (!isVerifiedPrincipal(value)) authorizationError('PRINCIPAL_UNVERIFIED')
  if (value.notAfter !== null && now >= value.notAfter) authorizationError('PRINCIPAL_EXPIRED')
  return value
}

export function principalDigest(principal: VerifiedPrincipal): string {
  assertVerifiedPrincipal(principal)
  return sha256Canonical({
    issuer: principal.issuer, subject: principal.subject, device_id: principal.deviceId,
    audience: principal.audience, session_id: principal.sessionId,
    scope_ids: principal.scopeIds, external_scope_ids: principal.externalScopeIds,
    capabilities: principal.capabilities, not_after: principal.notAfter,
  })
}

/** Used only by the route/handler bridge; principal objects still require branding. */
export function attachRpcTransportPrincipal(signal: AbortSignal, principal: VerifiedPrincipal | null, transportKind = 'http', request?: Request): void {
  if (principal !== null) assertVerifiedPrincipal(principal)
  TRANSPORT.set(signal, { principal, transportKind, request })
}

export function rpcTransportPrincipal(signal?: AbortSignal) {
  return signal ? TRANSPORT.get(signal) : undefined
}

/** In-process compatibility identity; never attached to an HTTP/remote transport. */
export function createLegacyDirectPrincipal(): VerifiedPrincipal {
  return brandPrincipal({
    issuer: 'agentos-legacy-direct', subject: 'in-process', deviceId: 'local', audience: 'agentos-context',
    sessionId: 'direct', scopeIds: [], externalScopeIds: [], capabilities: ['rpc:*'], legacy: true,
  })
}

export function principalHasCapability(principal: VerifiedPrincipal, ...capabilities: string[]): boolean {
  return capabilities.some(capability => principal.capabilities.includes(capability) || principal.capabilities.includes('*'))
}

const VOLATILE_PAYLOAD_FIELDS = new Set(['routeGrant', 'requestId', 'request_id', 'timestamp'])

export function semanticPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload
  return Object.fromEntries(Object.entries(payload as Record<string, unknown>).filter(([key]) => !VOLATILE_PAYLOAD_FIELDS.has(key)))
}

export function normalizedPayloadDigest(payload: unknown): string {
  try { return sha256Canonical(semanticPayload(payload)) }
  catch { authorizationError('ROUTE_GRANT_INVALID', 'payload') }
}

export const LOCAL_DESTINATION: Destination = Object.freeze({ kind: 'local', canonical_uri: '', account: '', project: '', region: '' })

export function normalizeDestination(value: unknown): Destination {
  if (!value || typeof value !== 'object' || Array.isArray(value)) authorizationError('ROUTE_DESTINATION_FORBIDDEN', 'destination')
  const input = value as Record<string, unknown>
  const kind = input.kind
  if (!['none', 'local', 'loopback', 'lan', 'internet', 'relay', 'provider'].includes(String(kind))) {
    authorizationError('ROUTE_DESTINATION_FORBIDDEN', 'destination.kind')
  }
  const uriInput = input.canonical_uri ?? input.canonicalUri ?? input.endpoint ?? ''
  if (typeof uriInput !== 'string') authorizationError('ROUTE_DESTINATION_FORBIDDEN', 'destination.canonical_uri')
  let canonicalUri = uriInput.trim()
  if (kind === 'none' || kind === 'local') {
    if (canonicalUri !== '') authorizationError('ROUTE_DESTINATION_FORBIDDEN', 'destination.canonical_uri')
  } else {
    try {
      const url = new URL(canonicalUri)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('invalid')
      url.hostname = url.hostname.toLowerCase()
      if ((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80')) url.port = ''
      canonicalUri = url.href
    } catch { authorizationError('ROUTE_DESTINATION_FORBIDDEN', 'destination.canonical_uri') }
  }
  const string = (key: string) => {
    const item = input[key] ?? ''
    if (typeof item !== 'string' || item.length > 512 || /[\u0000-\u001f]/u.test(item)) authorizationError('ROUTE_DESTINATION_FORBIDDEN', 'destination.' + key)
    return item.normalize('NFC')
  }
  return Object.freeze({ kind: kind as Destination['kind'], canonical_uri: canonicalUri, account: string('account'), project: string('project'), region: string('region') })
}

interface EffectDescriptor {
  targetClass: EffectTuple['target_class']
  operation: EffectTuple['operation']
  dataClass: EffectTuple['data_class']
  purpose: EffectTuple['purpose']
  reversibility: EffectTuple['reversibility']
  externalEffect?: EffectTuple['external_effect']
  targetScope?: EffectTuple['target_scope']
}

const descriptor = (
  operation: EffectTuple['operation'], dataClass: EffectTuple['data_class'] = 'personal_content',
  targetClass: EffectTuple['target_class'] = 'memory', purpose: EffectTuple['purpose'] = 'production',
  reversibility: EffectTuple['reversibility'] = 'reversible',
): EffectDescriptor => ({ operation, dataClass, targetClass, purpose, reversibility })

/** Closed server-side effect registry. No effect field is accepted from RPC payloads. */
export const RPC_EFFECT_REGISTRY: Readonly<Record<string, EffectDescriptor>> = Object.freeze({
  bootstrap: descriptor('read', 'personal_metadata'), scopes: descriptor('read', 'personal_metadata'),
  memories: descriptor('read'), memory: descriptor('read'), versions: descriptor('read'),
  entities: descriptor('read', 'personal_metadata'), graph: descriptor('read', 'personal_metadata'),
  reviews: descriptor('read'), schema: descriptor('read', 'public', 'database'),
  usage: descriptor('read', 'personal_metadata', 'database'), changes: descriptor('read', 'personal_metadata', 'database'),
  documents: descriptor('read', 'personal_metadata', 'database'), 'documents/search': descriptor('read', 'personal_content', 'database'),
  'document/chunks': descriptor('read', 'personal_content', 'database'),
  'document/layers': descriptor('read', 'personal_content', 'database'),
  'mental-models/list': descriptor('read', 'personal_content', 'database'),
  'context/fs': descriptor('read', 'personal_content', 'database'),
  'document/upload': descriptor('create', 'personal_content', 'database', 'production', 'compensable'),
  'document/reindex': descriptor('update', 'personal_content', 'database', 'production', 'compensable'),
  'document/delete': descriptor('delete', 'personal_content', 'database', 'production', 'compensable'),
  'documents/delete': descriptor('delete', 'personal_content', 'database', 'production', 'compensable'),
  'memory/save': descriptor('create', 'personal_content', 'memory', 'production', 'compensable'),
  'memory/distill': descriptor('create', 'personal_content', 'provider', 'tuning', 'compensable'),
  'consolidation/run': descriptor('execute', 'personal_content', 'memory', 'production', 'compensable'),
  'ops/health': descriptor('read', 'personal_metadata', 'database', 'health_check'),
  'runtime/get': descriptor('read', 'personal_metadata', 'database', 'health_check'),
  'runtime/control': descriptor('execute', 'personal_metadata', 'database', 'production', 'compensable'),
  'sources/list': descriptor('read', 'personal_metadata', 'database', 'health_check'),
  'sources/recommendations': descriptor('read', 'personal_metadata', 'filesystem', 'health_check'),
  'sources/grant-directory': descriptor('create', 'personal_metadata', 'filesystem', 'production', 'compensable'),
  'sources/grant-cloud': descriptor('execute', 'personal_content', 'provider', 'tuning'),
  'sources/revoke-directory': descriptor('delete', 'personal_metadata', 'filesystem', 'production', 'compensable'),
  'tasks/list': descriptor('read', 'personal_metadata', 'database', 'health_check'),
  'devices/list': descriptor('read', 'personal_metadata', 'database', 'health_check'),
  'experiments/list': descriptor('read', 'personal_metadata', 'database', 'evaluation'),
  'decisions/list': descriptor('read', 'personal_metadata', 'database', 'evaluation'),
  'experiments/candidate': descriptor('execute', 'personal_metadata', 'database', 'evaluation', 'compensable'),
  'ops/backup': descriptor('create', 'personal_content', 'filesystem', 'backup', 'compensable'),
  'answer/judge': descriptor('execute', 'personal_content', 'provider', 'evaluation'),
  'answer/evaluate': descriptor('execute', 'personal_content', 'provider', 'evaluation'),
  'knowledge/embedding': descriptor('execute', 'personal_content', 'provider', 'tuning'),
  'memory/search': descriptor('read'), 'memory/export': descriptor('export', 'personal_content', 'memory', 'production', 'compensable'),
  'memory/import': descriptor('create', 'personal_content', 'memory', 'migration', 'compensable'),
  metrics: descriptor('read', 'personal_metadata', 'database'),
  'memory/revise': descriptor('update', 'personal_content', 'memory', 'production', 'compensable'),
  'memory/invalidate': descriptor('update', 'personal_content', 'memory', 'production', 'compensable'),
  'memory/review': descriptor('update', 'personal_content', 'memory', 'production', 'compensable'),
  'memory/transition': descriptor('update', 'personal_content', 'memory', 'production', 'compensable'),
  'memory/retire': descriptor('delete', 'personal_content', 'memory', 'production', 'compensable'),
  'entity/create': descriptor('create', 'personal_metadata', 'database', 'production', 'compensable'),
  'entity/merge': descriptor('update', 'personal_metadata', 'database', 'production', 'compensable'),
  'relation/create': descriptor('create', 'personal_metadata', 'database', 'production', 'compensable'),
  'relation/review': descriptor('update', 'personal_metadata', 'database', 'production', 'compensable'),
  'schema/check': descriptor('read', 'personal_metadata', 'database'),
  'usage/policy': descriptor('admin', 'personal_metadata', 'database', 'production', 'compensable'),
  'verify-key': descriptor('execute', 'credential', 'provider', 'health_check'),
  models: descriptor('read', 'public', 'provider'),
  'models/retire': descriptor('admin', 'personal_metadata', 'database', 'production', 'compensable'),
  'assistant/chat': descriptor('execute', 'personal_content', 'provider', 'production', 'compensable'),
  'assistant/confirm': descriptor('execute', 'personal_content', 'memory', 'production', 'compensable'),
})

const NETWORK_EFFECT: Partial<Record<string, EffectTuple['external_effect']>> = {
  'memory/distill': 'network_write', 'answer/judge': 'network_write', 'answer/evaluate': 'network_write', 'verify-key': 'network_write', 'knowledge/embedding': 'network_write', 'sources/grant-cloud': 'network_write', 'assistant/chat': 'network_write',
}

function byteLength(value: unknown): number {
  try { return Buffer.byteLength(jcs(value), 'utf8') }
  catch { authorizationError('UNKNOWN_EFFECT', 'payload') }
}

export interface RpcEffectInput {
  principal: VerifiedPrincipal
  endpoint: string
  payload: unknown
  destination?: Destination
  registry?: Readonly<Record<string, EffectDescriptor>>
  now?: number
  compensationEvidence?: EffectManifest['compensation_evidence']
}

/** Builds and seals effect/v1 solely from verified identity, a closed registry and actual arguments. */
export function createRpcEffectManifest(input: RpcEffectInput): EffectManifest {
  const principal = assertVerifiedPrincipal(input.principal, input.now)
  const descriptor = input.registry?.[input.endpoint] ?? (input.registry ? undefined : RPC_EFFECT_REGISTRY[input.endpoint])
  if (!descriptor) authorizationError('UNKNOWN_EFFECT', 'tool')
  if (typeof input.endpoint !== 'string' || !/^[a-z0-9][a-z0-9/_-]*$/u.test(input.endpoint)) authorizationError('UNKNOWN_EFFECT', 'tool')
  let destination: Destination
  try { destination = normalizeDestination(input.destination ?? LOCAL_DESTINATION) }
  catch (error) { if (error instanceof AuthorizationError) authorizationError('UNKNOWN_EFFECT', 'destination'); throw error }
  const payloadDigest = normalizedPayloadDigest(input.payload)
  const size = byteLength(semanticPayload(input.payload))
  const resource: ResourceScope = {
    ...zeroResource(), call_count: 1,
    network_bytes: NETWORK_EFFECT[input.endpoint] && !['none', 'local'].includes(destination.kind) ? size : 0,
    disk_bytes: input.endpoint === 'document/upload' ? size : 0,
  }
  const remote = !['none', 'local'].includes(destination.kind)
  const externalEffect = remote ? NETWORK_EFFECT[input.endpoint] ?? descriptor.externalEffect : undefined
  if (remote && !externalEffect) authorizationError('UNKNOWN_EFFECT', 'externalEffect')
  const scopeId = input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)
    ? (input.payload as Record<string, unknown>).scopeId : undefined
  const targetScope = descriptor.targetScope ?? (scopeId === GLOBAL_SCOPE_ID ? 'global_authoritative'
    : typeof scopeId === 'string' && scopeId.startsWith('external:') ? 'external' : 'local_authoritative')
  const effect: EffectTuple = {
    tool: ('agentos-context.' + input.endpoint).replaceAll('/', '.'),
    target_class: descriptor.targetClass, target_scope: targetScope,
    operation: descriptor.operation, data_class: descriptor.dataClass, purpose: descriptor.purpose,
    reversibility: descriptor.reversibility, resource, destination,
    external_effect: externalEffect ?? descriptor.externalEffect ?? 'none', sync_reachable: false,
  }
  const principalBinding = principalDigest(principal)
  const artifactDigest = sha256Canonical({ protocol: 'agentos-context/rpc-effect/v1', principal: principalBinding, tool: effect.tool, payload_digest: payloadDigest })
  const knownGoodDigest = sha256Canonical('agentos-context/rpc-effect-baseline/v1')
  const dynamicEdge = {
    from_node: 'principal:' + principalBinding, to_node: effect.tool, kind: 'rpc' as const,
    resolution: 'resolved' as const, effect_tuple_hash: tupleHash(effect), evidence_hash: payloadDigest,
  }
  const manifest = sealEffectManifest({
    schema_version: 'effect/v1', artifact_digest: artifactDigest, known_good_digest: knownGoodDigest,
    effects: [effect], dynamic_edges: [dynamicEdge], compensation_evidence: input.compensationEvidence ?? [],
    dependency_digests: [], safety_boundary_changed: false, manifest_hash: '',
  })
  const validation = validateEffectManifest(manifest)
  if (!validation.valid) authorizationError('UNKNOWN_EFFECT', validation.issues[0]?.path ?? 'effect')
  return manifest
}

export const createEffectManifest = createRpcEffectManifest

export function authorizeRpcEffect(principalValue: VerifiedPrincipal, manifest: EffectManifest): void {
  const principal = assertVerifiedPrincipal(principalValue)
  const validation = validateEffectManifest(manifest)
  if (!validation.valid || manifest.effects.length !== 1) authorizationError('UNKNOWN_EFFECT')
  const effect = manifest.effects[0]
  const write = effect.operation !== 'read'
  const endpoint = effect.tool.replace(/^agentos-context\./u, '').replaceAll('.', '/')
  const capabilities = ['rpc:*', 'rpc:' + endpoint, write ? 'rpc:write' : 'rpc:read', write ? 'write' : 'read']
  if (effect.operation === 'admin') capabilities.push('admin')
  if (!principalHasCapability(principal, ...capabilities)) authorizationError(write ? 'WRITE_FORBIDDEN' : 'ACTION_FORBIDDEN', 'action')
  if (effect.external_effect !== 'none') {
    if (!principalHasCapability(principal, 'route:*', 'route:' + endpoint, 'rpc:*')) authorizationError('ROUTE_GRANT_REQUIRED')
  }
}

export interface DatabaseAdapter {
  transaction?: (work: () => unknown) => unknown
  get?: (sql: string, ...params: unknown[]) => any
  all?: (sql: string, ...params: unknown[]) => any[]
  run?: (sql: string, ...params: unknown[]) => any
  exec?: (sql: string) => unknown
  prepare?: (sql: string) => { get: (...params: unknown[]) => any, all: (...params: unknown[]) => any[], run: (...params: unknown[]) => any }
}

function databaseMethod(database: DatabaseAdapter, name: 'get' | 'all' | 'run', sql: string, params: unknown[]) {
  if (typeof database[name] === 'function') return database[name]!(sql, ...params)
  if (typeof database.prepare === 'function') return database.prepare(sql)[name](...params)
  throw new TypeError('A SQLite adapter with prepare/' + name + ' is required')
}
const dbGet = (db: DatabaseAdapter, sql: string, ...params: unknown[]) => databaseMethod(db, 'get', sql, params)
const dbAll = (db: DatabaseAdapter, sql: string, ...params: unknown[]) => databaseMethod(db, 'all', sql, params) as any[]
const dbRun = (db: DatabaseAdapter, sql: string, ...params: unknown[]) => databaseMethod(db, 'run', sql, params)

function transaction<T>(database: DatabaseAdapter, work: () => T): T {
  if (typeof database.transaction === 'function') {
    const result = database.transaction(work)
    // better-sqlite3 returns a transaction function; openSqlite executes directly.
    return (typeof result === 'function' ? (result as () => T)() : result) as T
  }
  if (typeof database.exec !== 'function') throw new TypeError('A transactional SQLite adapter is required')
  database.exec('BEGIN IMMEDIATE')
  try { const result = work(); database.exec('COMMIT'); return result }
  catch (error) { try { database.exec('ROLLBACK') } catch { /* preserve original */ } throw error }
}

const DDL = `
CREATE TABLE IF NOT EXISTS ctx_rpc_route_policies (
  policy_id TEXT PRIMARY KEY, policy_json TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
  revocation_sequence INTEGER NOT NULL, used_call_count INTEGER NOT NULL DEFAULT 0,
  used_token_count INTEGER NOT NULL DEFAULT 0, used_cost_micros INTEGER NOT NULL DEFAULT 0,
  used_network_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_rpc_route_grants (
  nonce TEXT PRIMARY KEY, grant_id TEXT NOT NULL UNIQUE, policy_id TEXT NOT NULL,
  grant_json TEXT NOT NULL, grant_hash TEXT NOT NULL, payload_digest TEXT NOT NULL,
  manifest_hash TEXT NOT NULL, purpose TEXT NOT NULL, destination_json TEXT NOT NULL,
  not_after INTEGER NOT NULL, revocation_sequence INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('issued','consumed','revoked')),
  replaced_by TEXT, created_at INTEGER NOT NULL, consumed_at INTEGER,
  FOREIGN KEY(policy_id) REFERENCES ctx_rpc_route_policies(policy_id)
) STRICT;
CREATE INDEX IF NOT EXISTS ctx_rpc_route_grants_policy ON ctx_rpc_route_grants(policy_id,state);
CREATE TABLE IF NOT EXISTS ctx_rpc_authorization_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
  at INTEGER NOT NULL, principal_digest TEXT NOT NULL, action TEXT NOT NULL,
  scope_id TEXT, grant_nonce TEXT, manifest_hash TEXT, payload_digest TEXT,
  error_code TEXT, details_json TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS ctx_rpc_route_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, nonce TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL, manifest_json TEXT NOT NULL, payload_digest TEXT NOT NULL,
  result_json TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','completed')),
  created_at INTEGER NOT NULL, FOREIGN KEY(nonce) REFERENCES ctx_rpc_route_grants(nonce)
) STRICT;
`

export function initializeAuthorizationDatabase(database: DatabaseAdapter): void {
  if (typeof database.exec !== 'function') throw new TypeError('SQLite exec is required')
  transaction(database, () => { database.exec!(DDL) })
}

export interface RouteBudget {
  callCount: number
  tokenCount: number
  costMicros: number
  networkBytes: number
}

export interface RoutePolicy {
  policy_id: string
  issuer: string
  subject: string
  device_id: string
  audience: string
  action: string
  purposes: string[]
  data_classes: string[]
  destinations: Destination[]
  provider: string
  models: string[]
  retention: string
  not_after: number
  budgets: RouteBudget
  revocation_sequence: number
}

function uint(value: unknown, field: string, fallback = 0): number {
  const result = value === undefined ? fallback : value
  if (!Number.isSafeInteger(result) || (result as number) < 0) authorizationError('ROUTE_GRANT_INVALID', field)
  return result as number
}

function routeText(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > 1024 || /[\u0000-\u001f]/u.test(value)) {
    authorizationError('ROUTE_GRANT_INVALID', field)
  }
  return value.normalize('NFC')
}

function budget(value: unknown, field = 'budget'): RouteBudget {
  const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  return {
    callCount: uint(row.callCount ?? row.call_count, field + '.callCount'),
    tokenCount: uint(row.tokenCount ?? row.token_count, field + '.tokenCount'),
    costMicros: uint(row.costMicros ?? row.cost_micros, field + '.costMicros'),
    networkBytes: uint(row.networkBytes ?? row.network_bytes, field + '.networkBytes'),
  }
}

function stringList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 128 || value.some(row => typeof row !== 'string' || !row)) {
    authorizationError('ROUTE_GRANT_INVALID', field)
  }
  const rows = value.map(row => routeText(row, field))
  if (new Set(rows).size !== rows.length) authorizationError('ROUTE_GRANT_INVALID', field)
  return rows.sort()
}

export function normalizeRoutePolicy(value: Record<string, unknown>): RoutePolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) authorizationError('ROUTE_POLICY_REQUIRED')
  const destinations = value.destinations ?? value.endpoints
  if (!Array.isArray(destinations) || destinations.length === 0) authorizationError('ROUTE_POLICY_REQUIRED', 'destinations')
  return {
    policy_id: routeText(value.policy_id ?? value.policyId ?? value.id, 'policyId'),
    issuer: routeText(value.issuer, 'issuer'), subject: routeText(value.subject, 'subject'),
    device_id: routeText(value.device_id ?? value.deviceId, 'deviceId'), audience: routeText(value.audience, 'audience'),
    action: routeText(value.action ?? value.tool, 'action'), purposes: stringList(value.purposes ?? (value.purpose ? [value.purpose] : undefined), 'purposes'),
    data_classes: stringList(value.data_classes ?? value.dataClasses ?? (value.dataClass ? [value.dataClass] : undefined), 'dataClasses'),
    destinations: destinations.map(normalizeDestination), provider: routeText(value.provider ?? '', 'provider', true),
    models: value.models === undefined && value.model === undefined ? [] : stringList(value.models ?? [value.model], 'models'),
    retention: routeText(value.retention, 'retention'), not_after: uint(value.not_after ?? value.notAfter, 'notAfter'),
    budgets: budget(value.budgets ?? value.budget, 'budgets'),
    revocation_sequence: uint(value.revocation_sequence ?? value.revocationSequence, 'revocationSequence'),
  }
}

export interface RouteGrant {
  schema_version: 'route-grant/v1'
  grant_id: string
  policy_id: string
  issuer: string
  subject: string
  device_id: string
  audience: string
  action: string
  payload_digest: string
  manifest_hash: string
  purpose: string
  data_class: string
  destination: Destination
  provider: string
  model: string
  retention: string
  budget: RouteBudget
  not_after: number
  nonce: string
  revocation_sequence: number
  grant_hash: string
  signature?: string
}

function grantHash(grant: Omit<RouteGrant, 'grant_hash'> & { grant_hash?: string }): string {
  const withoutSignature = withoutField(grant, 'signature') as Record<string, unknown>
  delete withoutSignature.grant_hash
  return sha256Canonical(withoutSignature)
}

function samePrincipal(policy: { issuer: string, subject: string, device_id: string, audience: string }, principal: VerifiedPrincipal): boolean {
  return policy.issuer === principal.issuer && policy.subject === principal.subject && policy.device_id === principal.deviceId && policy.audience === principal.audience
}

function sameDestination(left: Destination, right: Destination): boolean { return jcs(left) === jcs(right) }

function assertPolicyDimensions(policy: RoutePolicy, principal: VerifiedPrincipal, manifest: EffectManifest, destination: Destination, model: string, provider: string): void {
  const effect = manifest.effects[0]
  if (!effect || !samePrincipal(policy, principal) || policy.action !== effect.tool) authorizationError('ROUTE_POLICY_FORBIDDEN')
  if (!policy.purposes.includes(effect.purpose) || !policy.data_classes.includes(effect.data_class)) authorizationError('ROUTE_POLICY_FORBIDDEN')
  if (!policy.destinations.some(row => sameDestination(row, destination)) || !sameDestination(effect.destination, destination)) {
    authorizationError('ROUTE_DESTINATION_FORBIDDEN')
  }
  if (policy.provider !== provider) authorizationError('ROUTE_POLICY_FORBIDDEN', 'provider')
  if (policy.models.length && !policy.models.includes(model)) authorizationError('ROUTE_POLICY_FORBIDDEN', 'model')
  if (!['none','local'].includes(destination.kind) && (!policy.provider || !model || !policy.models.length)) authorizationError('ROUTE_POLICY_FORBIDDEN')
}

function parseGrant(value: unknown): RouteGrant {
  if (!value || typeof value !== 'object' || Array.isArray(value)) authorizationError('ROUTE_GRANT_INVALID')
  const row = value as Record<string, unknown>
  const allowed = new Set(['schema_version','grant_id','policy_id','issuer','subject','device_id','audience','action','payload_digest','manifest_hash','purpose','data_class','destination','provider','model','retention','budget','not_after','nonce','revocation_sequence','grant_hash','signature'])
  if (Object.keys(row).some(key => !allowed.has(key))) authorizationError('ROUTE_GRANT_INVALID')
  const grant = {
    schema_version: 'route-grant/v1', grant_id: routeText(row.grant_id, 'grantId'), policy_id: routeText(row.policy_id, 'policyId'),
    issuer: routeText(row.issuer, 'issuer'), subject: routeText(row.subject, 'subject'), device_id: routeText(row.device_id, 'deviceId'),
    audience: routeText(row.audience, 'audience'), action: routeText(row.action, 'action'), payload_digest: routeText(row.payload_digest, 'payloadDigest'),
    manifest_hash: routeText(row.manifest_hash, 'manifestHash'), purpose: routeText(row.purpose, 'purpose'), data_class: routeText(row.data_class, 'dataClass'),
    destination: normalizeDestination(row.destination), provider: routeText(row.provider ?? '', 'provider', true), model: routeText(row.model ?? '', 'model', true),
    retention: routeText(row.retention, 'retention'), budget: budget(row.budget), not_after: uint(row.not_after, 'notAfter'),
    nonce: routeText(row.nonce, 'nonce'), revocation_sequence: uint(row.revocation_sequence, 'revocationSequence'),
    grant_hash: routeText(row.grant_hash, 'grantHash'), ...(row.signature === undefined ? {} : { signature: routeText(row.signature, 'signature') }),
  } as RouteGrant
  if (row.schema_version !== 'route-grant/v1' || grantHash(grant) !== grant.grant_hash) authorizationError('ROUTE_GRANT_INVALID', 'grantHash')
  return grant
}

function audit(database: DatabaseAdapter, value: {
  kind: string, at: number, principalDigest?: string, action?: string, scopeId?: string | null,
  nonce?: string | null, manifestHash?: string | null, payloadDigest?: string | null,
  errorCode?: string | null, details?: unknown,
}): string {
  const eventId = 'audit:' + randomUUID()
  databaseMethod(database, 'run', `INSERT INTO ctx_rpc_authorization_audit(
    event_id,kind,at,principal_digest,action,scope_id,grant_nonce,manifest_hash,payload_digest,error_code,details_json
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [
    eventId, value.kind, value.at, value.principalDigest ?? '', value.action ?? '', value.scopeId ?? null,
    value.nonce ?? null, value.manifestHash ?? null, value.payloadDigest ?? null, value.errorCode ?? null,
    jcs(value.details ?? {}),
  ])
  return eventId
}

export function recordAuthorizationAudit(database: DatabaseAdapter, value: Parameters<typeof audit>[1]): string {
  return transaction(database, () => audit(database, value))
}

export interface RouteGrantAuthority {
  registerPolicy: (policy: Record<string, unknown>) => RoutePolicy
  getPolicy?: (policyId: string) => RoutePolicy | null
  renewPolicy?: (policy: Record<string, unknown>) => RoutePolicy
  issueGrant: (input: {
    policyId: string, principal: VerifiedPrincipal, payload: unknown, manifest: EffectManifest,
    destination?: Destination, provider?: string, model?: string, budget?: unknown, notAfter?: number, nonce?: string,
  }) => RouteGrant
  checkGrant: (input: {
    grant: string | RouteGrant, principal: VerifiedPrincipal, payload: unknown, manifest: EffectManifest,
    destination?: Destination, now?: number, verifySignature?: (grant: RouteGrant) => boolean | Promise<boolean>,
  }) => Promise<RouteGrant>
  consume: <T>(input: {
    grant: string | RouteGrant, principal: VerifiedPrincipal, payload: unknown, manifest: EffectManifest,
    destination?: Destination, now?: number, action?: string, scopeId?: string,
    verifySignature?: (grant: RouteGrant) => boolean,
    mutation: (context: { grant: RouteGrant, eventId: string }) => T,
    outbox?: (context: { grant: RouteGrant, eventId: string, result: T }) => unknown,
  }) => T extends Promise<unknown> ? never : { result: T, eventId: string, grant: RouteGrant }
  revokePolicy: (policyId: string, revocationSequence: number, now?: number) => void
  revokeGrant: (nonce: string, options?: { replacedBy?: string, now?: number }) => void
  listOutbox: () => unknown[]
  listAudit: () => unknown[]
}

export function createRouteGrantAuthority(options: { database: DatabaseAdapter, now?: () => number, nonce?: () => string }): RouteGrantAuthority {
  const database = options.database
  const now = options.now ?? Date.now
  const nonce = options.nonce ?? (() => randomUUID())
  initializeAuthorizationDatabase(database)
  const time = () => uint(now(), 'now')
  const storedPolicy = (policyId: string): RoutePolicy => {
    const row = dbGet(database, 'SELECT * FROM ctx_rpc_route_policies WHERE policy_id=?', policyId)
    if (!row) authorizationError('ROUTE_POLICY_REQUIRED')
    try { return normalizeRoutePolicy(JSON.parse(row.policy_json)) }
    catch { authorizationError('ROUTE_POLICY_REQUIRED') }
  }
  const storedGrant = (reference: string | RouteGrant): RouteGrant => {
    const nonceValue = typeof reference === 'string' ? reference : reference?.nonce
    if (typeof nonceValue !== 'string') authorizationError('ROUTE_GRANT_INVALID', 'nonce')
    const row = dbGet(database, 'SELECT * FROM ctx_rpc_route_grants WHERE nonce=?', nonceValue)
    if (!row) authorizationError('ROUTE_GRANT_NOT_FOUND')
    let stored: RouteGrant
    try { stored = parseGrant(JSON.parse(row.grant_json)) } catch { authorizationError('ROUTE_GRANT_INVALID') }
    if (typeof reference !== 'string') {
      const presented = parseGrant(reference)
      if (jcs(presented) !== jcs(stored)) authorizationError('ROUTE_GRANT_INVALID')
    }
    return stored
  }
  const checkStored = (grant: RouteGrant, principal: VerifiedPrincipal, payload: unknown, manifest: EffectManifest, destination?: Destination, at = time(), verifySignature?: (grant: RouteGrant) => boolean) => {
    assertVerifiedPrincipal(principal, at)
    const validation = validateEffectManifest(manifest)
    if (!validation.valid || manifest.effects.length !== 1) authorizationError('UNKNOWN_EFFECT')
    const row = dbGet(database, 'SELECT * FROM ctx_rpc_route_grants WHERE nonce=?', grant.nonce)
    const policyRow = dbGet(database, 'SELECT * FROM ctx_rpc_route_policies WHERE policy_id=?', grant.policy_id)
    if (!row || !policyRow) authorizationError('ROUTE_GRANT_NOT_FOUND')
    if (row.replaced_by) authorizationError('ROUTE_GRANT_REPLACED')
    if (row.state === 'consumed') authorizationError('ROUTE_GRANT_REPLAY')
    if (row.state === 'revoked' || policyRow.revoked === 1 || grant.revocation_sequence < Number(policyRow.revocation_sequence)) authorizationError('ROUTE_GRANT_REVOKED')
    if (at >= grant.not_after || at >= Number(JSON.parse(policyRow.policy_json).not_after)) authorizationError('ROUTE_GRANT_EXPIRED')
    if (grant.payload_digest !== normalizedPayloadDigest(payload)) authorizationError('ROUTE_PAYLOAD_MISMATCH')
    if (grant.manifest_hash !== manifest.manifest_hash) authorizationError('ROUTE_PAYLOAD_MISMATCH', 'manifestHash')
    const policy = normalizeRoutePolicy(JSON.parse(policyRow.policy_json))
    if (!samePrincipal(grant, principal) || grant.manifest_hash !== manifest.manifest_hash) authorizationError('ROUTE_PRINCIPAL_MISMATCH')
    const actualDestination = normalizeDestination(destination ?? manifest.effects[0].destination)
    assertPolicyDimensions(policy, principal, manifest, actualDestination, grant.model, grant.provider)
    if (grant.action !== manifest.effects[0].tool || grant.purpose !== manifest.effects[0].purpose || grant.data_class !== manifest.effects[0].data_class || grant.retention !== policy.retention) {
      authorizationError('ROUTE_POLICY_FORBIDDEN')
    }
    if (grant.signature !== undefined) {
      if (typeof verifySignature !== 'function') authorizationError('ROUTE_SIGNATURE_REQUIRED')
      let valid = false
      try { valid = verifySignature(grant) === true } catch { valid = false }
      if (!valid) authorizationError('ROUTE_SIGNATURE_REQUIRED')
    }
    return { grant, policy, policyRow, row }
  }
  return {
    registerPolicy(value) {
      const policy = normalizeRoutePolicy(value)
      transaction(database, () => {
        const previous = dbGet(database, 'SELECT * FROM ctx_rpc_route_policies WHERE policy_id=?', policy.policy_id)
        if (previous && policy.revocation_sequence <= Number(previous.revocation_sequence)) authorizationError('ROUTE_POLICY_FORBIDDEN', 'revocationSequence')
        if (previous) dbRun(database, "UPDATE ctx_rpc_route_grants SET state='revoked' WHERE policy_id=? AND state='issued'", policy.policy_id)
        dbRun(database, `INSERT INTO ctx_rpc_route_policies(policy_id,policy_json,revoked,revocation_sequence,updated_at)
          VALUES (?,?,0,?,?) ON CONFLICT(policy_id) DO UPDATE SET policy_json=excluded.policy_json,revoked=0,
          revocation_sequence=excluded.revocation_sequence,updated_at=excluded.updated_at`, policy.policy_id, jcs(policy), policy.revocation_sequence, time())
      })
      return policy
    },
    getPolicy(policyId) {
      const row = dbGet(database, 'SELECT * FROM ctx_rpc_route_policies WHERE policy_id=?', policyId)
      return row ? storedPolicy(policyId) : null
    },
    renewPolicy(value) {
      const policy = normalizeRoutePolicy(value)
      return transaction(database, () => {
        const previousRow = dbGet(database, 'SELECT * FROM ctx_rpc_route_policies WHERE policy_id=?', policy.policy_id)
        if (previousRow) {
          const previous = storedPolicy(policy.policy_id)
          if (policy.revocation_sequence < Number(previousRow.revocation_sequence)) authorizationError('ROUTE_POLICY_FORBIDDEN', 'revocationSequence')
          const candidateRecord = policy as unknown as Record<string, unknown>
          const previousRecord = previous as unknown as Record<string, unknown>
          const sameDimensions = Object.keys(candidateRecord).filter(key => !['not_after', 'revocation_sequence'].includes(key)).every(key => jcs(candidateRecord[key]) === jcs(previousRecord[key]))
          if (policy.revocation_sequence === Number(previousRow.revocation_sequence) && !sameDimensions) authorizationError('ROUTE_POLICY_FORBIDDEN', 'policyDimensions')
          if (policy.revocation_sequence > Number(previousRow.revocation_sequence) || !sameDimensions) dbRun(database, "UPDATE ctx_rpc_route_grants SET state='revoked' WHERE policy_id=? AND state='issued'", policy.policy_id)
          policy.not_after = Math.max(policy.not_after, previous.not_after)
        }
        dbRun(database, `INSERT INTO ctx_rpc_route_policies(policy_id,policy_json,revoked,revocation_sequence,updated_at)
          VALUES (?,?,0,?,?) ON CONFLICT(policy_id) DO UPDATE SET policy_json=excluded.policy_json,revoked=0,
          revocation_sequence=excluded.revocation_sequence,updated_at=excluded.updated_at`, policy.policy_id, jcs(policy), policy.revocation_sequence, time())
        return policy
      })
    },
    issueGrant(input) {
      const principal = assertVerifiedPrincipal(input.principal)
      if (!validateEffectManifest(input.manifest).valid || input.manifest.effects.length !== 1) authorizationError('UNKNOWN_EFFECT')
      return transaction(database, () => {
        const policy = storedPolicy(input.policyId)
        const policyRow = dbGet(database, 'SELECT * FROM ctx_rpc_route_policies WHERE policy_id=?', input.policyId)
        const at = time()
        if (policyRow.revoked === 1 || at >= policy.not_after) authorizationError('ROUTE_POLICY_FORBIDDEN')
        const effect = input.manifest.effects[0]
        const destination = normalizeDestination(input.destination ?? effect.destination)
        const model = routeText(input.model ?? (policy.models.length === 1 ? policy.models[0] : ''), 'model', true)
        const provider = routeText(input.provider ?? policy.provider, 'provider', true)
        assertPolicyDimensions(policy, principal, input.manifest, destination, model, provider)
        const requested = input.budget === undefined ? {
          callCount: 1, tokenCount: effect.resource.token_count,
          costMicros: effect.resource.cost_micros, networkBytes: effect.resource.network_bytes,
        } : budget(input.budget)
        const used = {
          callCount: Number(policyRow.used_call_count), tokenCount: Number(policyRow.used_token_count),
          costMicros: Number(policyRow.used_cost_micros), networkBytes: Number(policyRow.used_network_bytes),
        }
        const required = { callCount: 1, tokenCount: effect.resource.token_count, costMicros: effect.resource.cost_micros, networkBytes: effect.resource.network_bytes }
        for (const key of ['callCount','tokenCount','costMicros','networkBytes'] as const) {
          if (requested[key] < required[key] || requested[key] > policy.budgets[key] - used[key]) authorizationError('ROUTE_BUDGET_EXCEEDED', key)
        }
        const grantNonce = routeText(input.nonce ?? nonce(), 'nonce')
        const notAfter = Math.min(input.notAfter ?? at + 60_000, policy.not_after)
        if (!Number.isSafeInteger(notAfter) || notAfter <= at) authorizationError('ROUTE_GRANT_EXPIRED')
        const unsigned = {
          schema_version: 'route-grant/v1' as const, grant_id: 'route-grant:' + randomUUID(), policy_id: policy.policy_id,
          issuer: principal.issuer, subject: principal.subject, device_id: principal.deviceId, audience: principal.audience,
          action: effect.tool, payload_digest: normalizedPayloadDigest(input.payload), manifest_hash: input.manifest.manifest_hash,
          purpose: effect.purpose, data_class: effect.data_class, destination, provider, model,
          retention: policy.retention, budget: requested, not_after: notAfter, nonce: grantNonce,
          revocation_sequence: Math.max(policy.revocation_sequence, Number(policyRow.revocation_sequence)),
        }
        const grant: RouteGrant = { ...unsigned, grant_hash: grantHash(unsigned) }
        dbRun(database, `INSERT INTO ctx_rpc_route_grants(
          nonce,grant_id,policy_id,grant_json,grant_hash,payload_digest,manifest_hash,purpose,destination_json,
          not_after,revocation_sequence,state,created_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,'issued',?)`, grantNonce, grant.grant_id, grant.policy_id, jcs(grant), grant.grant_hash,
          grant.payload_digest, grant.manifest_hash, grant.purpose, jcs(destination), grant.not_after, grant.revocation_sequence, at)
        return grant
      })
    },
    async checkGrant(input) {
      const grant = storedGrant(input.grant)
      if (grant.signature !== undefined && typeof input.verifySignature !== 'function') authorizationError('ROUTE_SIGNATURE_REQUIRED')
      if (grant.signature !== undefined && input.verifySignature) {
        let valid = false
        try { valid = await input.verifySignature(grant) === true } catch { valid = false }
        if (!valid) authorizationError('ROUTE_SIGNATURE_REQUIRED')
      }
      return checkStored(grant, input.principal, input.payload, input.manifest, input.destination, input.now ?? time(),
        input.verifySignature ? () => true : undefined).grant
    },
    consume(input) {
      try {
        return transaction(database, () => {
          const grant = storedGrant(input.grant)
          const checked = checkStored(grant, input.principal, input.payload, input.manifest, input.destination, input.now ?? time(), input.verifySignature)
          const consumed = dbRun(database, "UPDATE ctx_rpc_route_grants SET state='consumed',consumed_at=? WHERE nonce=? AND state='issued'", input.now ?? time(), grant.nonce)
          if (Number(consumed?.changes ?? 0) !== 1) authorizationError('ROUTE_GRANT_REPLAY')
          const next = {
            callCount: Number(checked.policyRow.used_call_count) + grant.budget.callCount,
            tokenCount: Number(checked.policyRow.used_token_count) + grant.budget.tokenCount,
            costMicros: Number(checked.policyRow.used_cost_micros) + grant.budget.costMicros,
            networkBytes: Number(checked.policyRow.used_network_bytes) + grant.budget.networkBytes,
          }
          const budgets = checked.policy.budgets
          if (next.callCount > budgets.callCount || next.tokenCount > budgets.tokenCount || next.costMicros > budgets.costMicros || next.networkBytes > budgets.networkBytes) {
            authorizationError('ROUTE_BUDGET_EXCEEDED')
          }
          const changed = dbRun(database, `UPDATE ctx_rpc_route_policies SET used_call_count=?,used_token_count=?,used_cost_micros=?,
            used_network_bytes=?,updated_at=? WHERE policy_id=? AND revocation_sequence=?`, next.callCount, next.tokenCount, next.costMicros,
            next.networkBytes, input.now ?? time(), grant.policy_id, checked.policyRow.revocation_sequence)
          if (Number(changed?.changes ?? 0) !== 1) authorizationError('ROUTE_GRANT_REVOKED')
          const eventId = 'route-event:' + randomUUID()
          const result = input.mutation({ grant, eventId })
          if (result && typeof (result as unknown as Promise<unknown>).then === 'function') authorizationError('ROUTE_ATOMIC_EXECUTOR_REQUIRED')
          if (input.outbox) input.outbox({ grant, eventId, result })
          dbRun(database, `INSERT INTO ctx_rpc_route_outbox(event_id,nonce,kind,manifest_json,payload_digest,result_json,status,created_at)
            VALUES (?,?,?,?,?,?,'pending',?)`, eventId, grant.nonce, input.action ?? grant.action, jcs(input.manifest), grant.payload_digest,
            jcs(result === undefined ? null : result), input.now ?? time())
          audit(database, {
            kind: 'RouteGrantConsumed', at: input.now ?? time(), principalDigest: principalDigest(input.principal), action: grant.action,
            scopeId: input.scopeId, nonce: grant.nonce, manifestHash: grant.manifest_hash, payloadDigest: grant.payload_digest,
            details: { destination: grant.destination, purpose: grant.purpose, retention: grant.retention, budget: grant.budget },
          })
          return { result, eventId, grant }
        })
      } catch (error) {
        const code = error instanceof AuthorizationError ? error.code : 'ROUTE_GRANT_CONSUMPTION_FAILED'
        try {
          recordAuthorizationAudit(database, {
            kind: 'RouteGrantConsumptionFailed', at: input.now ?? time(), principalDigest: isVerifiedPrincipal(input.principal) ? principalDigest(input.principal) : '',
            action: input.manifest?.effects?.[0]?.tool ?? '', scopeId: input.scopeId,
            nonce: typeof input.grant === 'string' ? input.grant : input.grant?.nonce,
            manifestHash: input.manifest?.manifest_hash, payloadDigest: (() => { try { return normalizedPayloadDigest(input.payload) } catch { return '' } })(),
            errorCode: code, details: {},
          })
        } catch { /* The authorization error remains authoritative. */ }
        throw error
      }
    },
    revokePolicy(policyId, revocationSequence, at) {
      const sequence = uint(revocationSequence, 'revocationSequence')
      transaction(database, () => {
        const row = dbGet(database, 'SELECT * FROM ctx_rpc_route_policies WHERE policy_id=?', policyId)
        if (!row) authorizationError('ROUTE_POLICY_REQUIRED')
        if (sequence <= Number(row.revocation_sequence)) authorizationError('ROUTE_POLICY_FORBIDDEN', 'revocationSequence')
        dbRun(database, 'UPDATE ctx_rpc_route_policies SET revoked=1,revocation_sequence=?,updated_at=? WHERE policy_id=?', sequence, at ?? time(), policyId)
        dbRun(database, "UPDATE ctx_rpc_route_grants SET state='revoked' WHERE policy_id=? AND state='issued'", policyId)
      })
    },
    revokeGrant(nonceValue, options = {}) {
      transaction(database, () => {
        const grant = storedGrant(nonceValue)
        const row = dbGet(database, 'SELECT * FROM ctx_rpc_route_grants WHERE nonce=?', grant.nonce)
        if (row.state === 'consumed') authorizationError('ROUTE_GRANT_REPLAY')
        if (options.replacedBy !== undefined) {
          const replacement = storedGrant(options.replacedBy)
          const replacementRow = dbGet(database, 'SELECT * FROM ctx_rpc_route_grants WHERE nonce=?', replacement.nonce)
          if (replacementRow.state !== 'issued' || replacement.policy_id !== grant.policy_id || replacement.action !== grant.action
            || replacement.issuer !== grant.issuer || replacement.subject !== grant.subject || replacement.device_id !== grant.device_id
            || !sameDestination(replacement.destination, grant.destination) || replacement.retention !== grant.retention
            || replacement.purpose !== grant.purpose || replacement.data_class !== grant.data_class) authorizationError('ROUTE_POLICY_FORBIDDEN', 'replacedBy')
        }
        const changed = dbRun(database, "UPDATE ctx_rpc_route_grants SET state='revoked',replaced_by=? WHERE nonce=? AND state='issued'", options.replacedBy ?? null, nonceValue)
        if (Number(changed?.changes ?? 0) !== 1) authorizationError('ROUTE_GRANT_REVOKED')
      })
    },
    listOutbox() { return dbAll(database, 'SELECT * FROM ctx_rpc_route_outbox ORDER BY seq') },
    listAudit() { return dbAll(database, 'SELECT * FROM ctx_rpc_authorization_audit ORDER BY seq') },
  } as RouteGrantAuthority
}
