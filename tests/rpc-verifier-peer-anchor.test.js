import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../src/plugin.js'

function fakeCtx(dshShaped) {
  const routes = [], effects = []
  const connection = { fetch: { register(route) { routes.push(route); return () => {} } } }
  if (dshShaped) {
    connection.browserPeer = { principal: { kind: 'owner' } }
    connection.fetchRoutes = new Map()
    connection.createSharedFetchHandler = () => () => {}
  }
  const ctx = {
    logger: { info() {}, warn() {} }, credentials: { resolve: async () => undefined, describe: async () => ({ configured: false }) },
    tools: { register() { return () => {} } }, agents: {}, agentDefaultModel: {}, systemPrompt: {}, llm: {}, sessions: { get() { return undefined } },
    commands: { register() { return () => {} } }, skills: { register() { return () => {} } },
    connection,
    settings: { configure() { return () => {} } }, plugin() { return () => {} }, inject(_deps, fn) { fn(ctx); return () => {} },
    on() { return () => {} }, effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
    get(key) { if (key === 'commands') return this.commands; if (key === 'skill') return { register() { return () => {} } }; return this[key] },
  }
  return { ctx, routes, effects }
}
async function call(routes, transportContext) {
  const route = routes.find(row => row.path.endsWith('/runtime/get'))
  const request = new Request('http://localhost/api/agentos-context/v1/runtime/get', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'r', method: 'agentos-context/v1/runtime/get', payload: {} }) })
  const response = await route.fetch(request, transportContext)
  return (await response.json()).result
}
async function withHost(dshShaped, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-peer-anchor-'))
  const prevHome = process.env.OPENCONTEXT_HOME, prevSecret = process.env.AGENTOS_RECOVERY_SECRET
  process.env.OPENCONTEXT_HOME = dir
  process.env.AGENTOS_RECOVERY_SECRET = Buffer.alloc(32, 23).toString('base64url')
  const { ctx, routes, effects } = fakeCtx(dshShaped)
  try {
    await apply(ctx, { contextDbPath: path.join(dir, 'context.db'), enableKnowledge: false, enableInsights: false, capturePrompts: false, captureToolResults: false, autoSummarize: false, sourceAutoStart: false })
    await fn(routes)
  } finally {
    for (const dispose of effects.reverse()) if (typeof dispose === 'function') await dispose()
    if (prevHome === undefined) delete process.env.OPENCONTEXT_HOME; else process.env.OPENCONTEXT_HOME = prevHome
    if (prevSecret === undefined) delete process.env.AGENTOS_RECOVERY_SECRET; else process.env.AGENTOS_RECOVERY_SECRET = prevSecret
    rmSync(dir, { recursive: true, force: true })
  }
}

test('explicit non-owner peer is always rejected; owner peer is always admitted', async () => {
  await withHost(true, async routes => {
    const guest = await call(routes, { peer: { principal: { kind: 'guest' } } })
    assert.equal(guest.ok, false)
    assert.equal(guest.error.code, 'UNAUTHENTICATED')
    const owner = await call(routes, { peer: { principal: { kind: 'owner' } } })
    assert.equal(owner.ok, true)
  })
  await withHost(false, async routes => {
    const guest = await call(routes, { peer: { principal: { kind: 'guest' } } })
    assert.equal(guest.ok, false)
    assert.equal(guest.error.code, 'UNAUTHENTICATED')
    const owner = await call(routes, { peer: { principal: { kind: 'owner' } } })
    assert.equal(owner.ok, true)
  })
})

test('context-free calls fail closed on a non-DSH connection but are admitted on the real DSH service shape that pre-admits owners', async () => {
  await withHost(false, async routes => {
    const noContext = await call(routes, undefined)
    assert.equal(noContext.ok, false, 'non-DSH connection must fail closed without an owner peer')
    assert.equal(noContext.error.code, 'UNAUTHENTICATED')
    const empty = await call(routes, {})
    assert.equal(empty.ok, false)
    assert.equal(empty.error.code, 'UNAUTHENTICATED')
  })
  await withHost(true, async routes => {
    // The real DSH shared handler rejects non-owner peers with 403 before the route and invokes
    // route.fetch context-free for admitted owners (verified by verify:connection E2E).
    const noContext = await call(routes, undefined)
    assert.equal(noContext.ok, true, 'DSH service shape pre-admits owners; context-free owner call is admitted')
    const empty = await call(routes, {})
    assert.equal(empty.ok, true)
  })
})
