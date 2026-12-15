import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { RemoteConsoleServer } from '../src/context/multi-device/index.ts'

function makeServer(options = {}) {
  const calls = []
  const server = new RemoteConsoleServer({
    async authenticate({ credential, mode, principal }) {
      if (credential?.secret !== 'correct-synthetic-password') return null
      if (mode === 'reauthenticate' && principal?.subject !== 'alice') return null
      return { subject: 'alice', role: options.role ?? 'operator' }
    },
    async rpc(input) { calls.push(input); return { method: input.method, dto: input.params, principal: input.principal.subject } },
    ...options,
  })
  return { server, calls }
}
async function createSession(url, secret = 'correct-synthetic-password') {
  const response = await fetch(url + '/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ credential: { secret } }) })
  const body = await response.json()
  assert.equal(response.status, 200, JSON.stringify(body))
  return body.result
}
async function rpc(url, session, overrides = {}) {
  const headers = {
    authorization: 'Bearer ' + session.token,
    'content-type': 'application/json',
    'x-agentos-request': 'context-rpc-v1',
    'x-agentos-csrf': session.csrfToken,
    ...overrides.headers,
  }
  if (overrides.noAuth) delete headers.authorization
  if (overrides.noCsrf) delete headers['x-agentos-csrf']
  const response = await fetch(url + (overrides.path ?? '/rpc/v1'), {
    method: 'POST', headers,
    body: overrides.rawBody ?? JSON.stringify({ rpcId: 'http:' + Math.random(), method: 'context.v1.status', params: {}, ...overrides.body }),
  })
  return { response, body: await response.json() }
}

function rawPost(url, headers, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const request = http.request({ hostname: target.hostname, port: target.port, path: '/rpc/v1', method: 'POST', agent: false, headers }, response => {
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }))
    })
    request.on('error', reject)
    request.end(body)
  })
}

test('real RemoteConsole HTTP enforces session, CSRF, Host, Origin and read-only boundaries', async () => {
  const f = makeServer()
  const { url } = await f.server.listen(0)
  try {
    const session = await createSession(url)
    const valid = await rpc(url, session)
    assert.equal(valid.response.status, 200)
    assert.equal(f.calls[0].readOnly, true)
    assert.equal((await rpc(url, session, { noAuth: true })).response.status, 401)
    assert.equal((await rpc(url, session, { noCsrf: true })).body.error.code, 'CSRF_REJECTED')
    const hostile = await rawPost(url, { host: 'attacker.example', authorization: 'Bearer ' + session.token, 'content-type': 'application/json', 'x-agentos-request': 'context-rpc-v1', 'x-agentos-csrf': session.csrfToken }, JSON.stringify({ rpcId: 'hostile', method: 'context.v1.status', params: {} }))
    assert.equal(hostile.body.error.code, 'HOST_REJECTED')
    assert.equal((await rpc(url, session, { headers: { origin: 'https://attacker.example' } })).body.error.code, 'ORIGIN_REJECTED')
    const embedded = await rpc(url, session, { headers: { 'sec-fetch-dest': 'iframe' } })
    assert.equal(embedded.response.status, 403)
    assert.equal(embedded.body.error.code, 'EMBEDDED_CONTEXT_REJECTED')
    assert.equal(embedded.response.headers.get('x-frame-options'), 'DENY')
    const write = await rpc(url, session, { body: { method: 'sync.v1.append', params: { value: 'forbidden' } } })
    assert.equal(write.response.status, 403)
    assert.equal(write.body.error.code, 'READ_ONLY')
    assert.equal((await rpc(url, session, { body: { method: 'legacy.graph.builder' } })).response.status, 404)
    assert.equal((await rpc(url, session, { rawBody: '{not-json' })).response.status, 400)
    assert.equal((await rpc(url, { ...session, token: session.token.slice(0, -1) + (session.token.endsWith('a') ? 'b' : 'a') })).response.status, 401)
    assert.equal(f.calls.length, 1)
  } finally { await f.server.close() }
})

test('real RemoteConsole HTTP supports loopback writes and the reauthentication endpoint', async () => {
  const f = makeServer({ readOnly: false, allowRemote: true })
  const { url } = await f.server.listen(0)
  try {
    const session = await createSession(url)
    const write = { method: 'sync.v1.append', params: { value: 'remote-sensitive-write' } }
    const missing = await rpc(url, session, { body: write })
    assert.equal(missing.response.status, 200, 'loopback writes do not require remote reauthentication')
    const wrongSecret = await fetch(url + '/reauthenticate', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + session.token },
      body: JSON.stringify({ credential: { secret: 'wrong' }, ...write }),
    })
    assert.equal(wrongSecret.status, 401)
    const grantResponse = await fetch(url + '/reauthenticate', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + session.token },
      body: JSON.stringify({ credential: { secret: 'correct-synthetic-password' }, ...write }),
    })
    assert.equal(grantResponse.status, 200)
    const grant = (await grantResponse.json()).result
    const authorized = await rpc(url, session, { body: write, headers: { 'x-agentos-reauthorization': grant.reauthorizationToken } })
    assert.equal(authorized.response.status, 200)
    assert.equal(authorized.body.result.dto.value, 'remote-sensitive-write')
    const replay = await rpc(url, session, { body: write, headers: { 'x-agentos-reauthorization': grant.reauthorizationToken } })
    assert.equal(replay.response.status, 200, 'loopback is not a remote high-risk call')
    assert.equal(f.calls.length, 3)
  } finally { await f.server.close() }
})
