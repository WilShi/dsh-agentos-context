import test from 'node:test'
import assert from 'node:assert/strict'
import { RemoteConsoleServer } from '../src/context/multi-device/index.ts'

function fixture(options = {}) {
  const clock = { value: 1000 }
  const calls = []
  const server = new RemoteConsoleServer({
    async authenticate({ credential, mode, principal }) {
      if (credential?.secret !== 'correct-synthetic-password') return null
      if (mode === 'reauthenticate' && principal?.subject !== 'alice') return null
      return { subject: 'alice', role: options.role ?? 'operator' }
    },
    async rpc(input) {
      calls.push(input)
      return { method: input.method, dto: input.params, principal: input.principal.subject }
    },
    now: () => clock.value,
    ...options.server,
  })
  return { clock, calls, server }
}

async function login(f, overrides = {}) {
  return f.server.createSession({
    credential: { secret: 'correct-synthetic-password' },
    remoteAddress: '127.0.0.1',
    host: '127.0.0.1',
    ...overrides,
  })
}

function request(session, overrides = {}) {
  const headers = {
    host: '127.0.0.1',
    authorization: 'Bearer ' + session.token,
    'content-type': 'application/json',
    'x-agentos-request': 'context-rpc-v1',
    'x-agentos-csrf': session.csrfToken,
    ...overrides.headers,
  }
  return {
    remoteAddress: '127.0.0.1',
    host: '127.0.0.1',
    ...overrides,
    headers,
    body: {
      rpcId: 'rpc:synthetic',
      method: 'context.v1.status',
      params: {},
      ...overrides.body,
    },
  }
}

function remoteRequest(session, overrides = {}) {
  return request(session, {
    remoteAddress: '203.0.113.10',
    host: 'console.example',
    secureTransport: true,
    origin: 'https://console.example',
    ...overrides,
    headers: {
      host: 'console.example',
      origin: 'https://console.example',
      ...overrides.headers,
    },
  })
}

test('console defaults to authenticated loopback read-only DTO and rejects CSRF, rebinding and embedding', async () => {
  const f = fixture()
  assert.equal(f.server.readOnly, true)
  assert.equal(f.server.allowRemote, false)
  await assert.rejects(f.server.createSession({
    credential: { secret: 'wrong' }, remoteAddress: '127.0.0.1', host: '127.0.0.1',
  }), { code: 'UNAUTHENTICATED' })
  const session = await login(f)

  const unauthenticated = request(session)
  unauthenticated.headers.authorization = undefined
  assert.equal((await f.server.handle(unauthenticated)).status, 401)

  const valid = await f.server.handle(request(session))
  assert.equal(valid.status, 200)
  assert.deepEqual(valid.body.result.dto, {})
  assert.equal(f.calls[0].readOnly, true)

  const write = await f.server.handle(request(session, { body: { method: 'sync.v1.append', params: { value: 'forbidden' } } }))
  assert.equal(write.status, 403)
  assert.equal(write.body.error.code, 'READ_ONLY')
  assert.equal(f.calls.length, 1)

  const legacy = await f.server.handle(request(session, { body: { method: 'legacy.graph.builder', params: {} } }))
  assert.equal(legacy.status, 404)
  assert.equal(legacy.body.error.code, 'METHOD_NOT_FOUND')

  const missingCsrf = request(session)
  delete missingCsrf.headers['x-agentos-csrf']
  assert.equal((await f.server.handle(missingCsrf)).body.error.code, 'CSRF_REJECTED')
  assert.equal((await f.server.handle(request(session, { host: 'attacker.example', headers: { host: 'attacker.example' } }))).body.error.code, 'HOST_REJECTED')
  assert.equal((await f.server.handle(request(session, { origin: 'https://attacker.example', headers: { origin: 'https://attacker.example' } }))).body.error.code, 'ORIGIN_REJECTED')
  const embedded = await f.server.handle(request(session, { headers: { 'sec-fetch-dest': 'iframe' } }))
  assert.equal(embedded.status, 403)
  assert.equal(embedded.body.error.code, 'EMBEDDED_CONTEXT_REJECTED')
  assert.equal(embedded.headers['X-Frame-Options'], 'DENY')
  assert.match(embedded.headers['Content-Security-Policy'], /frame-ancestors 'none'/)
  const remote = await f.server.handle(request(session, { remoteAddress: '192.0.2.20' }))
  assert.equal(remote.body.error.code, 'REMOTE_DISABLED')
  assert.ok(!JSON.stringify(f.server.audit).includes(session.token))
  assert.ok(!JSON.stringify(f.server.audit).includes(session.csrfToken))
  assert.ok(!JSON.stringify(f.server.audit).includes('correct-synthetic-password'))
})

test('remote high-risk RPC requires short-lived method-and-params-bound one-time reauthentication', async () => {
  const f = fixture({ server: {
    allowRemote: true,
    readOnly: false,
    allowedHosts: ['console.example'],
    allowedOrigins: ['https://console.example'],
    sessionTtlMs: 10_000,
    reauthorizationTtlMs: 50,
  } })
  const session = await login(f, {
    remoteAddress: '203.0.113.10',
    host: 'console.example',
    origin: 'https://console.example',
    secureTransport: true,
  })
  const write = { method: 'sync.v1.append', params: { value: 'remote-sensitive-write' } }
  const missing = await f.server.handle(remoteRequest(session, { body: write }))
  assert.equal(missing.status, 403)
  assert.equal(missing.body.error.code, 'REAUTHENTICATION_REQUIRED')

  await assert.rejects(f.server.reauthenticate({
    token: session.token,
    credential: { secret: 'wrong' },
    ...write,
    remoteAddress: '203.0.113.10',
    host: 'console.example',
    origin: 'https://console.example',
    secureTransport: true,
  }), { code: 'UNAUTHENTICATED' })

  const grant = await f.server.reauthenticate({
    token: session.token,
    credential: { secret: 'correct-synthetic-password' },
    ...write,
    remoteAddress: '203.0.113.10',
    host: 'console.example',
    origin: 'https://console.example',
    secureTransport: true,
  })
  const wrongParams = await f.server.handle(remoteRequest(session, {
    body: { method: write.method, params: { value: 'different' } },
    headers: { 'x-agentos-reauthorization': grant.reauthorizationToken },
  }))
  assert.equal(wrongParams.body.error.code, 'REAUTHENTICATION_REQUIRED')
  const authorized = await f.server.handle(remoteRequest(session, {
    body: write,
    headers: { 'x-agentos-reauthorization': grant.reauthorizationToken },
  }))
  assert.equal(authorized.status, 200)
  assert.equal(authorized.body.result.dto.value, 'remote-sensitive-write')
  const replay = await f.server.handle(remoteRequest(session, {
    body: write,
    headers: { 'x-agentos-reauthorization': grant.reauthorizationToken },
  }))
  assert.equal(replay.body.error.code, 'REAUTHENTICATION_REPLAY')

  const expiring = await f.server.reauthenticate({
    token: session.token,
    credential: { secret: 'correct-synthetic-password' },
    ...write,
    remoteAddress: '203.0.113.10',
    host: 'console.example',
    origin: 'https://console.example',
    secureTransport: true,
  })
  f.clock.value += 51
  const expired = await f.server.handle(remoteRequest(session, {
    body: write,
    headers: { 'x-agentos-reauthorization': expiring.reauthorizationToken },
  }))
  assert.equal(expired.body.error.code, 'REAUTHENTICATION_EXPIRED')

  const insecure = remoteRequest(session, { secureTransport: false })
  assert.equal((await f.server.handle(insecure)).body.error.code, 'REMOTE_TLS_REQUIRED')
  const read = await f.server.handle(remoteRequest(session))
  assert.equal(read.status, 200, 'read-only DTO does not need high-risk reauthentication')
})

test('console sessions expire and per-client fixed-window rate limits recover without leaking secrets', async () => {
  const expiring = fixture({ server: { sessionTtlMs: 100, rateLimit: { limit: 20, windowMs: 1000 } } })
  const old = await login(expiring)
  expiring.clock.value = 1101
  const expired = await expiring.server.handle(request(old))
  assert.equal(expired.status, 401)
  assert.equal(expired.body.error.code, 'SESSION_EXPIRED')

  const limited = fixture({ server: { sessionTtlMs: 10_000, rateLimit: { limit: 2, windowMs: 100 } } })
  const session = await login(limited)
  assert.equal((await limited.server.handle(request(session, { body: { rpcId: 'one' } }))).status, 200)
  assert.equal((await limited.server.handle(request(session, { body: { rpcId: 'two' } }))).status, 200)
  const blocked = await limited.server.handle(request(session, { body: { rpcId: 'three' } }))
  assert.equal(blocked.status, 429)
  assert.equal(blocked.body.error.code, 'RATE_LIMITED')
  assert.equal(typeof blocked.body.error.retryAfterMs, 'number')
  assert.equal(limited.calls.length, 2)
  limited.clock.value += 101
  assert.equal((await limited.server.handle(request(session, { body: { rpcId: 'four' } }))).status, 200)
  assert.equal(limited.server.revokeSubject('alice'), 1)
  assert.equal((await limited.server.handle(request(session))).body.error.code, 'UNAUTHENTICATED')
  assert.ok(!JSON.stringify(limited.server.audit).includes(session.token))
})
