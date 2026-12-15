import { createServer as createHttpServer } from 'node:http'
import type { Server as HttpServer } from 'node:http'
import { isIP } from 'node:net'
import {
  cloneJson,
  deepFreeze,
  fail,
  identifier,
  integer,
  isPlainObject,
  MultiDeviceError,
  randomId,
  safeEqual,
  sha256,
} from './crypto.ts'

export type ConsoleRole = 'reader' | 'operator' | 'admin'
export interface ConsolePrincipal {
  subject: string
  role: ConsoleRole
}

export interface ConsoleRequest {
  method?: string
  path?: string
  headers?: Record<string, string | undefined>
  host?: string
  origin?: string
  remoteAddress: string
  secureTransport?: boolean
  body?: unknown
}

export interface ConsoleResponse {
  status: number
  headers: Record<string, string>
  body: unknown
}

interface ConsoleMethod {
  access: 'read' | 'write'
  highRisk?: boolean
  admin?: boolean
}

const METHODS: Record<string, ConsoleMethod> = Object.freeze({
  'context.v1.status': { access: 'read' },
  'context.v1.scopes': { access: 'read' },
  'context.v1.memories': { access: 'read' },
  'context.v1.memory': { access: 'read' },
  'context.v1.graph': { access: 'read' },
  'sync.v1.status': { access: 'read' },
  'sync.v1.head': { access: 'read' },
  'context.v1.memory.save': { access: 'write', highRisk: true },
  'context.v1.memory.retire': { access: 'write', highRisk: true },
  'sync.v1.append': { access: 'write', highRisk: true },
  'console.v1.restart': { access: 'write', highRisk: true, admin: true },
})

const ERROR_STATUS: Record<string, number> = {
  INVALID_INPUT: 400,
  INVALID_RPC: 400,
  METHOD_NOT_FOUND: 404,
  UNAUTHENTICATED: 401,
  SESSION_EXPIRED: 401,
  CSRF_REJECTED: 403,
  HOST_REJECTED: 403,
  ORIGIN_REJECTED: 403,
  EMBEDDED_CONTEXT_REJECTED: 403,
  REMOTE_DISABLED: 403,
  REMOTE_TLS_REQUIRED: 403,
  READ_ONLY: 403,
  FORBIDDEN: 403,
  REAUTHENTICATION_REQUIRED: 403,
  REAUTHENTICATION_EXPIRED: 403,
  REAUTHENTICATION_REPLAY: 403,
  RATE_LIMITED: 429,
  PAYLOAD_TOO_LARGE: 413,
}

interface Session {
  tokenHash: string
  csrfHash: string
  principal: ConsolePrincipal
  expiresAt: number
}

interface Reauthorization {
  tokenHash: string
  sessionHash: string
  method: string
  paramsDigest: string
  expiresAt: number
  used: boolean
}

interface RateWindow {
  start: number
  count: number
}

export interface RemoteConsoleOptions {
  authenticate: (input: {
    credential: unknown
    mode: 'initial' | 'reauthenticate'
    principal?: ConsolePrincipal
  }) => ConsolePrincipal | null | undefined | Promise<ConsolePrincipal | null | undefined>
  rpc: (input: {
    method: string
    params: unknown
    principal: ConsolePrincipal
    remote: boolean
    readOnly: boolean
  }) => unknown | Promise<unknown>
  host?: string
  readOnly?: boolean
  allowRemote?: boolean
  allowedHosts?: string[]
  allowedOrigins?: string[]
  sessionTtlMs?: number
  reauthorizationTtlMs?: number
  rateLimit?: { limit: number, windowMs: number }
  maxBodyBytes?: number
  now?: () => number
}

function loopback(address: string): boolean {
  const normalized = address.toLowerCase().split('%', 1)[0]
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1' || normalized === 'localhost'
}

function hostName(value: string): string {
  if (!value || value.length > 255 || /[\s/@\\]/u.test(value)) fail('HOST_REJECTED')
  try {
    const url = new URL('http://' + (isIP(value) === 6 ? '[' + value + ']' : value))
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) fail('HOST_REJECTED')
    return url.hostname.toLowerCase().replace(/^[|]$/gu, '').replace(/.$/u, '')
  } catch (error) {
    if (error instanceof MultiDeviceError) throw error
    return fail('HOST_REJECTED')
  }
}

function publicPrincipal(principal: ConsolePrincipal): ConsolePrincipal {
  identifier(principal.subject, 'principal.subject', 256)
  if (!['reader', 'operator', 'admin'].includes(principal.role)) fail('UNAUTHENTICATED')
  return { subject: principal.subject, role: principal.role }
}

/** Stable DTO/RPC only. No service object, legacy graph builder, or executable callback crosses this boundary. */
export class RemoteConsoleServer {
  readonly host: string
  readonly readOnly: boolean
  readonly allowRemote: boolean
  readonly allowedHosts: Set<string>
  readonly allowedOrigins?: Set<string>
  readonly sessionTtlMs: number
  readonly reauthorizationTtlMs: number
  readonly rateLimit: { limit: number, windowMs: number }
  readonly maxBodyBytes: number
  readonly now: () => number
  readonly authenticate: RemoteConsoleOptions['authenticate']
  readonly rpc: RemoteConsoleOptions['rpc']
  readonly sessions = new Map<string, Session>()
  readonly reauthorizations = new Map<string, Reauthorization>()
  readonly rateWindows = new Map<string, RateWindow>()
  readonly audit: { at: number, action: string, outcome: 'ok' | 'denied', method?: string, subject?: string, remote: boolean }[] = []
  httpServer: HttpServer | null = null

  constructor(options: RemoteConsoleOptions) {
    this.host = options.host ?? '127.0.0.1'
    if (!loopback(this.host) && options.allowRemote !== true) fail('REMOTE_DISABLED')
    this.readOnly = options.readOnly ?? true
    this.allowRemote = options.allowRemote ?? false
    this.allowedHosts = new Set((options.allowedHosts ?? [this.host, 'localhost', '127.0.0.1', '::1']).map(hostName))
    this.allowedOrigins = options.allowedOrigins ? new Set(options.allowedOrigins.map(origin => new URL(origin).origin)) : undefined
    this.sessionTtlMs = integer(options.sessionTtlMs ?? 15 * 60_000, 'sessionTtlMs', 1)
    this.reauthorizationTtlMs = integer(options.reauthorizationTtlMs ?? 60_000, 'reauthorizationTtlMs', 1)
    this.rateLimit = {
      limit: integer(options.rateLimit?.limit ?? 30, 'rateLimit.limit', 1),
      windowMs: integer(options.rateLimit?.windowMs ?? 60_000, 'rateLimit.windowMs', 1),
    }
    this.maxBodyBytes = integer(options.maxBodyBytes ?? 1024 * 1024, 'maxBodyBytes', 1)
    this.now = options.now ?? Date.now
    this.authenticate = options.authenticate
    this.rpc = options.rpc
  }

  securityHeaders(): Record<string, string> {
    return {
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    }
  }

  #remote(request: { remoteAddress: string }): boolean {
    return !loopback(request.remoteAddress)
  }

  #assertTransport(request: { remoteAddress: string, host?: string, origin?: string, secureTransport?: boolean, headers?: Record<string, string | undefined> }): boolean {
    const remote = this.#remote(request)
    if (remote && !this.allowRemote) fail('REMOTE_DISABLED')
    if (remote && request.secureTransport !== true) fail('REMOTE_TLS_REQUIRED')
    const host = hostName(request.host ?? request.headers?.host ?? '')
    if (!this.allowedHosts.has(host)) fail('HOST_REJECTED')
    const destination = request.headers?.['sec-fetch-dest']
    if (destination && ['iframe', 'object', 'embed'].includes(destination.toLowerCase())) fail('EMBEDDED_CONTEXT_REJECTED')
    const fetchSite = request.headers?.['sec-fetch-site']
    if (fetchSite && !['same-origin', 'none'].includes(fetchSite.toLowerCase())) fail('ORIGIN_REJECTED')
    const origin = request.origin ?? request.headers?.origin
    if (origin) {
      let parsed: URL
      try { parsed = new URL(origin) } catch { return fail('ORIGIN_REJECTED') }
      if (origin === 'null' || !['http:', 'https:'].includes(parsed.protocol)) fail('ORIGIN_REJECTED')
      const normalizedOrigin = parsed.origin
      if (this.allowedOrigins ? !this.allowedOrigins.has(normalizedOrigin) : hostName(parsed.host) !== host) fail('ORIGIN_REJECTED')
      if (remote && parsed.protocol !== 'https:') fail('ORIGIN_REJECTED')
    }
    return remote
  }

  #consume(key: string): void {
    const now = this.now()
    const previous = this.rateWindows.get(key)
    const window = !previous || now - previous.start >= this.rateLimit.windowMs ? { start: now, count: 0 } : previous
    if (window.count >= this.rateLimit.limit) {
      this.rateWindows.set(key, window)
      fail('RATE_LIMITED', { retryable: true, details: { retryAfterMs: Math.max(0, window.start + this.rateLimit.windowMs - now) } })
    }
    window.count++
    this.rateWindows.set(key, window)
  }

  async createSession(input: {
    credential: unknown
    remoteAddress: string
    host?: string
    origin?: string
    secureTransport?: boolean
    headers?: Record<string, string | undefined>
  }) {
    const remote = this.#remote(input)
    try {
      this.#assertTransport(input)
      this.#consume('login:' + (remote ? 'remote' : 'loopback') + ':' + input.remoteAddress)
      const authenticated = await this.authenticate({ credential: input.credential, mode: 'initial' })
      if (!authenticated) fail('UNAUTHENTICATED')
      const principal = publicPrincipal(authenticated)
      const token = 'console:' + randomId(32)
      const csrfToken = randomId(32)
      const tokenHash = sha256(token)
      const expiresAt = this.now() + this.sessionTtlMs
      this.sessions.set(tokenHash, {
        tokenHash,
        csrfHash: sha256(csrfToken),
        principal,
        expiresAt,
      })
      this.audit.push({ at: this.now(), action: 'login', outcome: 'ok', subject: principal.subject, remote })
      return deepFreeze({ token, csrfToken, expiresAt, principal })
    } catch (error) {
      this.audit.push({ at: this.now(), action: 'login', outcome: 'denied', remote })
      throw error
    }
  }

  #session(token: string): Session {
    const hash = sha256(token)
    const session = this.sessions.get(hash)
    if (!session) fail('UNAUTHENTICATED')
    if (this.now() > session.expiresAt) {
      this.sessions.delete(hash)
      fail('SESSION_EXPIRED')
    }
    return session
  }

  async reauthenticate(input: {
    token: string
    credential: unknown
    method: string
    params: unknown
    remoteAddress: string
    host?: string
    origin?: string
    secureTransport?: boolean
    headers?: Record<string, string | undefined>
  }) {
    const remote = this.#remote(input)
    try {
      this.#assertTransport(input)
      this.#consume('reauth:' + input.remoteAddress)
      const session = this.#session(input.token)
      if (!Object.hasOwn(METHODS, input.method) || METHODS[input.method].highRisk !== true) fail('METHOD_NOT_FOUND')
      const principal = publicPrincipal((await this.authenticate({ credential: input.credential, mode: 'reauthenticate', principal: session.principal })) ?? fail('UNAUTHENTICATED'))
      if (principal.subject !== session.principal.subject || principal.role !== session.principal.role) fail('REAUTHENTICATION_REQUIRED')
      const token = 'reauth:' + randomId(32)
      const tokenHash = sha256(token)
      const expiresAt = this.now() + this.reauthorizationTtlMs
      this.reauthorizations.set(tokenHash, {
        tokenHash,
        sessionHash: session.tokenHash,
        method: input.method,
        paramsDigest: sha256(cloneJson(input.params)),
        expiresAt,
        used: false,
      })
      this.audit.push({ at: this.now(), action: 'reauthenticate', outcome: 'ok', subject: session.principal.subject, remote })
      return deepFreeze({ reauthorizationToken: token, expiresAt })
    } catch (error) {
      this.audit.push({ at: this.now(), action: 'reauthenticate', outcome: 'denied', remote })
      throw error
    }
  }

  #assertReauthorization(header: string | undefined, session: Session, method: string, params: unknown): void {
    if (!header) fail('REAUTHENTICATION_REQUIRED')
    const hash = sha256(header)
    const grant = this.reauthorizations.get(hash)
    if (!grant || grant.sessionHash !== session.tokenHash || grant.method !== method || grant.paramsDigest !== sha256(cloneJson(params))) fail('REAUTHENTICATION_REQUIRED')
    if (grant.used) fail('REAUTHENTICATION_REPLAY')
    if (this.now() > grant.expiresAt) {
      this.reauthorizations.delete(hash)
      fail('REAUTHENTICATION_EXPIRED')
    }
    grant.used = true
  }

  #response(status: number, body: unknown): ConsoleResponse {
    return { status, headers: { ...this.securityHeaders(), 'Content-Type': 'application/json; charset=utf-8' }, body }
  }

  #error(error: unknown, rpcId?: string): ConsoleResponse {
    const known = error instanceof MultiDeviceError
    const code = known ? error.code : 'INTERNAL'
    const status = known ? ERROR_STATUS[code] ?? 400 : 500
    const retryAfterMs = known && typeof error.details?.retryAfterMs === 'number' ? error.details.retryAfterMs : undefined
    return this.#response(status, {
      ok: false,
      ...(rpcId ? { rpcId } : {}),
      error: { code, message: code, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) },
    })
  }

  async handle(request: ConsoleRequest): Promise<ConsoleResponse> {
    let rpcId: string | undefined
    let method: string | undefined
    let subject: string | undefined
    const remote = this.#remote(request)
    try {
      this.#assertTransport(request)
      if ((request.method ?? 'POST') !== 'POST' || (request.path ?? '/rpc/v1') !== '/rpc/v1') fail('METHOD_NOT_FOUND')
      const contentType = request.headers?.['content-type']?.split(';', 1)[0].trim().toLowerCase()
      if (contentType !== 'application/json' || request.headers?.['x-agentos-request'] !== 'context-rpc-v1') fail('CSRF_REJECTED')
      this.#consume('rpc:' + request.remoteAddress)
      const authorization = request.headers?.authorization
      if (!authorization?.startsWith('Bearer ') || authorization.length > 4096) fail('UNAUTHENTICATED')
      const session = this.#session(authorization.slice(7))
      subject = session.principal.subject
      const csrf = request.headers?.['x-agentos-csrf']
      if (!csrf || !safeEqual(sha256(csrf), session.csrfHash)) fail('CSRF_REJECTED')
      if (!isPlainObject(request.body) || Buffer.byteLength(JSON.stringify(request.body)) > this.maxBodyBytes) fail('PAYLOAD_TOO_LARGE')
      const body = cloneJson(request.body) as Record<string, unknown>
      if (Object.keys(body).some(key => !['rpcId', 'method', 'params'].includes(key)) || typeof body.rpcId !== 'string' || typeof body.method !== 'string' || !Object.hasOwn(body, 'params')) fail('INVALID_RPC')
      rpcId = identifier(body.rpcId, 'rpcId', 128)
      method = identifier(body.method, 'method', 128)
      if (!Object.hasOwn(METHODS, method)) fail('METHOD_NOT_FOUND')
      const definition = METHODS[method]
      if (definition.access === 'write' && this.readOnly) fail('READ_ONLY')
      if (definition.admin && session.principal.role !== 'admin') fail('FORBIDDEN')
      if (definition.access === 'write' && session.principal.role === 'reader') fail('FORBIDDEN')
      if (remote && definition.highRisk) this.#assertReauthorization(request.headers?.['x-agentos-reauthorization'], session, method, body.params)
      const result = await this.rpc({
        method,
        params: body.params,
        principal: session.principal,
        remote,
        readOnly: this.readOnly,
      })
      const safeResult = cloneJson(result === undefined ? null : result)
      if (Buffer.byteLength(JSON.stringify(safeResult)) > this.maxBodyBytes) fail('PAYLOAD_TOO_LARGE')
      this.audit.push({ at: this.now(), action: 'rpc', outcome: 'ok', method, subject, remote })
      return this.#response(200, { ok: true, rpcId, result: safeResult })
    } catch (error) {
      this.audit.push({ at: this.now(), action: 'rpc', outcome: 'denied', ...(method ? { method } : {}), ...(subject ? { subject } : {}), remote })
      return this.#error(error, rpcId)
    }
  }

  revokeSubject(subject: string): number {
    let revoked = 0
    for (const [hash, session] of this.sessions) {
      if (session.principal.subject === subject) {
        this.sessions.delete(hash)
        revoked++
      }
    }
    for (const [hash, grant] of this.reauthorizations) if (!this.sessions.has(grant.sessionHash)) this.reauthorizations.delete(hash)
    return revoked
  }

  /** Optional HTTP adapter. Tests and embedded hosts may instead use handle() with synthetic requests. */
  async listen(port = 0): Promise<{ host: string, port: number, url: string }> {
    if (this.httpServer) fail('ALREADY_LISTENING')
    const server = createHttpServer(async (request, response) => {
      let result: ConsoleResponse
      try {
        const chunks: Buffer[] = []
        let length = 0
        for await (const chunk of request) {
          const bytes = Buffer.from(chunk)
          length += bytes.length
          if (length > this.maxBodyBytes) fail('PAYLOAD_TOO_LARGE')
          chunks.push(bytes)
        }
        const text = Buffer.concat(chunks).toString('utf8')
        let body: { credential?: unknown, method?: string, params?: unknown }
        try { body = text ? JSON.parse(text) as { credential?: unknown, method?: string, params?: unknown } : {} } catch { fail('INVALID_INPUT') }
        const headers = Object.fromEntries(Object.entries(request.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
        const common = {
          headers,
          host: request.headers.host,
          origin: request.headers.origin,
          remoteAddress: request.socket.remoteAddress ?? '',
          secureTransport: (request.socket as typeof request.socket & { encrypted?: boolean }).encrypted === true,
        }
        if (request.url === '/session' && request.method === 'POST') {
          const created = await this.createSession({ ...common, credential: body.credential })
          result = this.#response(200, { ok: true, result: created })
        } else if (request.url === '/reauthenticate' && request.method === 'POST') {
          const grant = await this.reauthenticate({
            ...common,
            token: request.headers.authorization?.slice(7) ?? '',
            credential: body.credential,
            method: body.method ?? '',
            params: body.params,
          })
          result = this.#response(200, { ok: true, result: grant })
        } else {
          result = await this.handle({ ...common, method: request.method, path: request.url, body })
        }
      } catch (error) {
        result = this.#error(error)
      }
      response.writeHead(result.status, result.headers)
      response.end(JSON.stringify(result.body))
    })
    this.httpServer = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, this.host, () => resolve())
    })
    const address = server.address()
    if (!address || typeof address === 'string') fail('LISTEN_FAILED')
    const host = this.host.includes(':') ? '[' + this.host + ']' : this.host
    return { host: this.host, port: address.port, url: 'http://' + host + ':' + address.port }
  }

  async close(): Promise<void> {
    const server = this.httpServer
    this.httpServer = null
    if (!server) return
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    this.sessions.clear()
    this.reauthorizations.clear()
  }
}
