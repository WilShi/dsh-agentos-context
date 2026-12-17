import http from 'node:http'
if (!process.env.AGENTOS_RECOVERY_SECRET) process.env.AGENTOS_RECOVERY_SECRET = Buffer.alloc(32, 19).toString('base64url')
import https from 'node:https'
import { execFileSync } from 'node:child_process'
import { Agent as UndiciAgent } from 'undici'
import fs from 'node:fs'
import { build as bundleDsh } from 'esbuild'
import assert from 'node:assert/strict'
import { Context } from '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/cordis/lib/index.js'
import { HostConnectionService } from '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-connection/lib/index.js'
import { createContextRpcRoute } from '../src/context/rpc-route.ts'
import { createContextRpcHandler, safeContextError } from '../src/context/rpc-service.js'

const dshRoot = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-connection'
const runtime = '/tmp/agentos-dsh-connection-runtime'
fs.rmSync(runtime, { recursive: true, force: true })
fs.mkdirSync(runtime, { recursive: true })
function copyDshTree(source, destination) {
  fs.mkdirSync(destination, { recursive: true })
  for (const name of fs.readdirSync(source)) {
    const from = source + '/' + name, to = destination + '/' + name
    if (fs.statSync(from).isDirectory()) copyDshTree(from, to)
    else fs.writeFileSync(to, fs.readFileSync(from))
  }
}
copyDshTree(dshRoot + '/src', runtime + '/src')
const copiedPackages = new Set()
function copyPackage(name) {
  if (copiedPackages.has(name)) return
  copiedPackages.add(name)
  const source = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/' + name
  if (!fs.existsSync(source)) return
  copyDshTree(source, runtime + '/node_modules/' + name)
  const pkg = JSON.parse(fs.readFileSync(source + '/package.json', 'utf8'))
  for (const dependency of new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})])) copyPackage(dependency)
}
copyPackage('@deepseek-ai/dsh-credentials')
await bundleDsh({ entryPoints: [runtime + '/src/authentication.ts', runtime + '/src/client/rpc.ts', runtime + '/src/http-bridge.ts'], outdir: runtime + '/built', bundle: true, format: 'esm', platform: 'node', target: 'node22', external: ['@deepseek-ai/*', 'node:*'] })
const { ConnectionAuthentication } = await import(runtime + '/built/authentication.js')
const { createWebConnectionRpc } = await import(runtime + '/built/client/rpc.js')
const { bridge } = await import(runtime + '/built/http-bridge.js')

const useTlsCa = process.env.AGENTOS_CONNECTION_TLS_CA === '1'
const useTls = process.env.AGENTOS_CONNECTION_TLS === '1' || useTlsCa
const ctx = new Context()
const routes = []
ctx.provide('webServer', { host: '127.0.0.1', protocol: useTls ? 'https:' : 'http:', register(route) { routes.push(route); return () => {} } })
// DSH 0.3.0: ConnectionAuthentication is a Service; HostConnectionService reads it
// from ctx and takes (ctx, trustedHosts). Credential issuance moved out of this
// package (authenticatedUrl/authorizeIndex removed); a provider admits the owner.
const auth = new ConnectionAuthentication(ctx)
const connection = new HostConnectionService(ctx, [])
const OWNER_COOKIE = 'agentos_owner_token=owner-test'
auth.register({ authenticate: request => {
  const headers = request.headers
  const raw = headers instanceof Headers ? headers.get('cookie') : headers.cookie
  const cookie = Array.isArray(raw) ? raw.join('; ') : String(raw ?? '')
  return cookie.includes(OWNER_COOKIE) ? connection.browserPeer : undefined
} })
const handler = createContextRpcHandler({ service: {}, runtime: { snapshot: () => ({ state: 'Running', revision: 7, updatedAt: '2026-01-01T00:00:00.000Z' }) }, config: { scopeId: 'local' } })
const route = createContextRpcRoute('runtime/get', async (endpoint, payload, signal, transport) => {
  try { return { ok: true, value: await handler(endpoint, payload, signal, transport) } }
  catch (error) { return { ok: false, error: safeContextError(error) } }
}, {
  requirePrincipal: true,
  principalVerifier: ({ transportContext }) => {
    // Mirrors production: the shared handler pre-rejects non-owner peers (403) and invokes
    // the route context-free for admitted owners; an explicit non-owner peer still rejects.
    const peerKind = transportContext?.peer?.principal?.kind
    if (peerKind && peerKind !== 'owner') throw Object.assign(new Error('unauthenticated'), { code: 'UNAUTHENTICATED' })
    return { issuer: 'dsh-connection-owner', subject: 'owner', deviceId: 'host-connection', audience: 'agentos-context', sessionId: 'owner', scopeIds: [], externalScopeIds: [], capabilities: ['rpc:*', 'scope:*'], notAfter: null }
  },
})
const disposeRoute = connection.fetch.register(route)
const shared = connection.createSharedFetchHandler('/api')
let server
let nonOwner
let dispatcher
const tlsDir = useTls ? fs.mkdtempSync('/tmp/agentos-connection-tls-') : null
try {
  if (useTlsCa) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', tlsDir + '/ca.key', '-out', tlsDir + '/ca.crt', '-days', '1', '-subj', '/CN=AgentOS Test CA'])
    execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', tlsDir + '/server.key', '-out', tlsDir + '/server.csr', '-subj', '/CN=localhost'])
    fs.writeFileSync(tlsDir + '/san.cnf', 'subjectAltName=DNS:localhost,IP:127.0.0.1\n')
    execFileSync('openssl', ['x509', '-req', '-in', tlsDir + '/server.csr', '-CA', tlsDir + '/ca.crt', '-CAkey', tlsDir + '/ca.key', '-CAcreateserial', '-out', tlsDir + '/server.crt', '-days', '1', '-sha256', '-extfile', tlsDir + '/san.cnf'])
  } else if (useTls) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', tlsDir + '/key.pem', '-out', tlsDir + '/cert.pem', '-days', '1', '-subj', '/CN=localhost'])
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  }
  const handler = async (req, res) => {
    if (req.url === '/' || req.url?.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('context'); return }
    if (req.url?.startsWith('/api/')) {
      const admission = connection.admit(req)
      if ('rejection' in admission) { res.writeHead(admission.rejection); res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden'); return }
      await bridge(req, res, shared, admission.peer, 36 * 1024 * 1024)
      return
    }
    res.writeHead(404); res.end()
  }
  server = useTls ? https.createServer({ key: fs.readFileSync(tlsDir + (useTlsCa ? '/server.key' : '/key.pem')), cert: fs.readFileSync(tlsDir + (useTlsCa ? '/server.crt' : '/cert.pem')) }, handler) : http.createServer(handler)
  await new Promise(resolve => server.listen(0, 'localhost', resolve))
  const baseUrl = (useTls ? 'https' : 'http') + '://localhost:' + server.address().port + '/'
  dispatcher = useTlsCa ? new UndiciAgent({ connect: { ca: fs.readFileSync(tlsDir + '/ca.crt') } }) : null
  const fetchCarrier = (input, init = {}) => fetch(input, { ...init, ...(dispatcher ? { dispatcher } : {}) })
  // DSH 0.3.0 issues credentials via authentication plugins (authenticatedUrl removed);
  // the worker presents the owner credential the registered provider accepts.
  const cookie = OWNER_COOKIE
  const rpc = createWebConnectionRpc((input, init) => fetchCarrier(new URL(input, baseUrl), { ...init, headers: { ...init.headers, cookie } }))
  const result = await rpc.call('/api', 'agentos-context/v1/runtime/get', {})
  assert.equal(result.ok, true)
  assert.equal(result.value.state, 'Running')
  assert.equal(result.value.revision, 7)
  nonOwner = connection.createPeer({ principal: { kind: 'user' } })
  const envelope = JSON.stringify({ type: 'client-request', rpcId: 'non-owner', method: 'agentos-context/v1/runtime/get', payload: {} })
  const forbidden = await shared.fetch(new Request(baseUrl + 'api/agentos-context/v1/runtime/get', { method: 'POST', headers: { 'content-type': 'application/json' }, body: envelope }), nonOwner)
  assert.equal(forbidden.status, 403)
  const noCookie = await fetchCarrier(baseUrl + 'api/agentos-context/v1/runtime/get', { method: 'POST', headers: { 'content-type': 'application/json' }, body: envelope })
  assert.equal(noCookie.status, 401)
  const malformed = await fetchCarrier(baseUrl + 'api/agentos-context/v1/runtime/get', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: 'not-json' })
  assert.equal(malformed.status, 400)
  const authority = new URL(baseUrl).host
  assert.equal(connection.admit({ headers: { host: 'evil.example', cookie } }).rejection, 403)
  assert.equal(connection.admit({ headers: { host: authority, origin: 'https://evil.example', cookie } }).rejection, 403)
  assert.equal(connection.admit({ headers: { host: authority } }).rejection, 401)
  console.log(JSON.stringify({ ok: true, credential: 'provider-owner-cookie', ownerPeer: 'owner', runtime: result.value.state, revision: result.value.revision, nonOwnerStatus: forbidden.status, noCookieStatus: noCookie.status, malformedStatus: malformed.status, badHostStatus: 403, badOriginStatus: 403, rpcEnvelope: true, exactRoute: true, selfSignedFixture: useTls && !useTlsCa, caSignedFixture: useTlsCa, certificateVerification: useTlsCa ? 'ca-chain' : useTls ? 'self-signed-test-only' : 'not-applicable', productionTls: false }))
} finally {
  await disposeRoute()
  await nonOwner?.dispose()
  await connection.browserPeer.dispose()
  if (server) await new Promise(resolve => server.close(resolve))
  fs.rmSync(runtime, { recursive: true, force: true })
  if (dispatcher) await dispatcher.close()
  if (tlsDir) fs.rmSync(tlsDir, { recursive: true, force: true })
}
