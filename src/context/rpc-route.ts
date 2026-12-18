import type {
  ConnectionFetchRoute,
  ConnectionRpcResult,
} from '@deepseek-ai/dsh-client-connection'
import {
  attachRpcTransportPrincipal,
  safeAuthorizationError,
  verifyRpcPrincipal,
  AuthorizationError,
  type VerifiedPrincipal,
} from './authorization.ts'

export interface ContextRpcTransportContext {
  request: Request
  principal: VerifiedPrincipal | null
  transportKind: 'http'
}

export interface ContextRpcRouteOptions {
  authenticate?: (input: {
    request: Request
    endpoint: string
    payload: unknown
    signal: AbortSignal
    transportContext?: unknown
  }) => unknown | Promise<unknown>
  principalVerifier?: ContextRpcRouteOptions['authenticate']
  requirePrincipal?: boolean
}

interface ContextClientRequest {
  type: 'client-request'
  rpcId: string
  method: string
  payload: unknown
}
function parseClientRequest(value: unknown): ContextClientRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (
    record.type !== 'client-request' ||
    typeof record.rpcId !== 'string' ||
    typeof record.method !== 'string' ||
    !Object.hasOwn(record, 'payload')
  ) return null
  return {
    type: 'client-request',
    rpcId: record.rpcId,
    method: record.method,
    payload: record.payload,
  }
}
type ContextRpcHandler = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  context?: ContextRpcTransportContext,
) => Promise<ConnectionRpcResult<unknown>>
export const MAX_CONTEXT_RPC_REQUEST_BYTES = 36 * 1024 * 1024
export const CONTEXT_RPC_PREFIX = 'agentos-context/v1/'
export const CONTEXT_RPC_ENDPOINTS = [
  'bootstrap',
  'scopes',
  'memories',
  'memory',
  'versions',
  'entities',
  'graph',
  'reviews',
  'schema',
  'usage',
  'changes',
  'documents',
  'documents/search',
  'document/chunks',
  'document/layers',
  'mental-models/list',
  'context/fs',
  'document/upload',
  'document/reindex',
  'document/delete',
  'documents/delete',
  'memory/distill',
  'memory/save',
  'memory/revise',
  'memory/review',
  'memory/transition',
  'memory/retire',
  'memory/invalidate',
  'consolidation/run',
  'answer/judge',
  'ops/health',
  'ops/backup',
  'runtime/get',
  'runtime/control',
  'sources/list',
  'sources/recommendations',
  'sources/grant-directory',
  'sources/revoke-directory',
  'sources/grant-cloud',
  'tasks/list',
  'devices/list',
  'experiments/list',
  'decisions/list',
  'experiments/candidate',
  'answer/evaluate',
  'memory/search',
  'memory/export',
  'memory/import',
  'metrics',
  'entity/create',
  'entity/merge',
  'relation/create',
  'relation/review',
  'schema/check',
  'usage/policy',
  'verify-key',
  'models',
  'models/retire',
  'assistant/chat',
  'assistant/confirm',
] as const
async function readBody(request: Request) {
  const declared = request.headers.get('content-length')
  if (declared !== null && Number(declared) > MAX_CONTEXT_RPC_REQUEST_BYTES)
    return null
  if (!request.body) return ''
  const reader = request.body.getReader(),
    chunks = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > MAX_CONTEXT_RPC_REQUEST_BYTES) {
        try {
          await reader.cancel('request limit exceeded')
        } catch (_error) {
          // Cancellation is best-effort after the request limit has already won.
        }
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map(x => Buffer.from(x))).toString('utf8')
}
const response = (rpcId: string, result: ConnectionRpcResult<unknown>) =>
  Response.json({ type: 'server-response', rpcId, result })
export function createContextRpcRoute(
  endpoint: string,
  handler: ContextRpcHandler,
  options: ContextRpcRouteOptions = {},
): ConnectionFetchRoute {
  const method = CONTEXT_RPC_PREFIX + endpoint
  return {
    path: '/api/' + method,
    methods: ['POST'],
    requestBody: 'streaming',
    async fetch(request, transportContext?: unknown) {
      if (
        request.headers
          .get('content-type')
          ?.split(';', 1)[0]
          ?.trim()
          .toLowerCase() !== 'application/json'
      )
        return new Response('content type must be application/json', {
          status: 415,
        })
      let text
      try {
        text = await readBody(request)
      } catch {
        return new Response('body read failed', { status: 400 })
      }
      if (text === null)
        return new Response('request too large', { status: 413 })
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        return new Response('body is not JSON', { status: 400 })
      }
      const parsed = parseClientRequest(raw)
      if (parsed === null)
        return new Response('invalid client request', { status: 400 })
      if (parsed.method !== method)
        return response(parsed.rpcId, {
          ok: false,
          error: {
            code: 'gateway/bad-request',
            message: 'RPC method does not match route',
            details: {},
          },
        })
      let principal: VerifiedPrincipal | null = null
      const authenticate = options.authenticate ?? options.principalVerifier
      if (authenticate) {
        try {
          principal = await verifyRpcPrincipal({
            verifier: input => authenticate({
              request: input.request!, endpoint: input.endpoint!, payload: input.payload, signal: input.signal!, transportContext,
            }),
            request,
            endpoint,
            payload: parsed.payload,
            signal: request.signal,
          })
        } catch (error) {
          return response(parsed.rpcId, { ok: false, error: safeAuthorizationError(error) })
        }
      } else if (options.requirePrincipal === true) {
        return response(parsed.rpcId, {
          ok: false,
          error: safeAuthorizationError(new AuthorizationError('UNAUTHENTICATED')),
        })
      }
      // The signal bridge preserves authenticated transport identity through
      // the existing plugin callback. It never manufactures a LocalWriter lease.
      attachRpcTransportPrincipal(request.signal, principal, 'http', request)
      return response(
        parsed.rpcId,
        await handler(endpoint, parsed.payload, request.signal, {
          request,
          principal,
          transportKind: 'http',
        }),
      )
    },
  }
}
