import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../src/plugin.js'
import { getOrCreateIdentity } from '../src/context/key-vault.ts'

test('runtime pause and safe stop persist through real HTTP RPC across restarts', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-runtime-persistence-'))
  const previousHome = process.env.OPENCONTEXT_HOME
  const previousRecovery = process.env.AGENTOS_RECOVERY_SECRET
  process.env.OPENCONTEXT_HOME = dir
  process.env.AGENTOS_RECOVERY_SECRET = Buffer.alloc(32, 13).toString('base64url')
  const created = await getOrCreateIdentity({ directory: path.join(dir, 'security'), deviceId: 'device:local', scope: 'local', recoverySecret: process.env.AGENTOS_RECOVERY_SECRET })
  await created.vault.close()
  process.env.AGENTOS_RECOVERY_SECRET = created.recoverySecret
  function context() {
    const routes = [], effects = [], handlers = new Map()
    const ctx = {
      logger: { info() {}, warn() {} }, credentials: { resolve: async () => undefined, describe: async () => ({ configured: false }) },
      tools: { register() { return () => {} } }, agents: {}, agentDefaultModel: {}, systemPrompt: {}, llm: {}, sessions: { get() { return undefined } },
      commands: { register() { return () => {} } }, skills: { register() { return () => {} } }, connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
      settings: { configure() { return () => {} } }, plugin() { return () => {} }, inject(_deps, fn) { fn(ctx); return () => {} },
      on(event, fn) { const rows = handlers.get(event) ?? []; rows.push(fn); handlers.set(event, rows); return () => {} },
      effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
      get(key) { if (key === 'commands') return this.commands; if (key === 'skill') return { register() { return () => {} } }; return this[key] },
    }
    return { ctx, routes, effects }
  }
  async function call(routes, endpoint, payload = {}) {
    const route = routes.find(row => row.path.endsWith(endpoint))
    assert.ok(route, 'missing route ' + endpoint)
    const request = new Request('http://localhost/api/agentos-context/v1/' + endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'r', method: 'agentos-context/v1/' + endpoint, payload }) })
    // Second argument simulates the DSH Connection transport after owner-peer authentication.
    const response = await route.fetch(request, { peer: { principal: { kind: 'owner' } } })
    const body = await response.json()
    assert.equal(body.result.ok, true, JSON.stringify(body.result))
    return body.result.value
  }
  async function start() {
    const { ctx, routes, effects } = context()
    await apply(ctx, { contextDbPath: path.join(dir, 'context.db'), enableKnowledge: false, enableInsights: false, capturePrompts: false, captureToolResults: false, autoSummarize: false })
    return { routes, effects }
  }
  try {
    const first = await start()
    assert.equal((await call(first.routes, 'runtime/get')).state, 'Running')
    assert.equal((await call(first.routes, 'runtime/control', { action: 'pause', expectedRevision: 2 })).state, 'Paused')
    assert.equal((await call(first.routes, 'runtime/control', { action: 'safeStop', expectedRevision: 3, confirmation: '安全停止' })).state, 'SafeStopped')
    for (const dispose of first.effects.reverse()) if (typeof dispose === 'function') await dispose()
    const second = await start()
    assert.equal((await call(second.routes, 'runtime/get')).state, 'SafeStopped')
    assert.equal((await call(second.routes, 'runtime/control', { action: 'resume', expectedRevision: 4 })).state, 'Running')
    for (const dispose of second.effects.reverse()) if (typeof dispose === 'function') await dispose()
  } finally {
    if (previousHome === undefined) delete process.env.OPENCONTEXT_HOME
    else process.env.OPENCONTEXT_HOME = previousHome
    if (previousRecovery === undefined) delete process.env.AGENTOS_RECOVERY_SECRET
    else process.env.AGENTOS_RECOVERY_SECRET = previousRecovery
    rmSync(dir, { recursive: true, force: true })
  }
})
