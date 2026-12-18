import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../src/plugin.js'
import { createContextRpcHandler } from '../src/context/rpc-service.js'

async function checkDegradedStartup(contextDbPath) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-degraded-startup-'))
  const previousHome = process.env.OPENCONTEXT_HOME
  process.env.OPENCONTEXT_HOME = dir
  const tools = [], routes = [], effects = [], handlers = new Map()
  const ctx = {
    logger: { info() {}, warn() {} }, credentials: { resolve: async () => undefined, describe: async () => ({ configured: false }) },
    tools: { register(tool) { tools.push(tool); return () => {} } }, agents: {}, agentDefaultModel: {}, systemPrompt: {}, llm: {}, sessions: { get() { return undefined } },
    commands: { register() { return () => {} } }, skills: { register() { return () => {} } }, connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
    settings: { configure() { return () => {} } }, plugin() { return () => {} }, inject(_deps, fn) { fn(ctx); return () => {} },
    on(event, fn) { const rows = handlers.get(event) ?? []; rows.push(fn); handlers.set(event, rows); return () => {} },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
    get(key) { if (key === 'commands') return this.commands; if (key === 'skill') return { register() { return () => {} } }; return this[key] },
  }
  try {
    await apply(ctx, { contextDbPath: contextDbPath ?? dir, enableKnowledge: false, enableInsights: false, capturePrompts: false, captureToolResults: false, autoSummarize: false })
    assert.ok(tools.some(tool => tool.name === 'memory_search'))
    assert.equal(routes.length, 60)
    const unavailable = { snapshot: () => ({ state: 'Running', revision: 1, updatedAt: 1 }) }
    const handler = createContextRpcHandler({ service: {}, config: {}, runtime: unavailable, sources: {}, security: { public: { roster: { devices: [] } } } })
    assert.deepEqual(await handler('sources/list', {}), [])
    assert.deepEqual(await handler('devices/list', {}), [])
  } finally {
    for (const dispose of effects.reverse()) if (typeof dispose === 'function') await dispose()
    if (previousHome === undefined) delete process.env.OPENCONTEXT_HOME
    else process.env.OPENCONTEXT_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  }
}

test('degraded context storage preserves read-only plugin startup and clean shutdown', () => checkDegradedStartup(null))

test('invalid context path also preserves degraded startup and clean shutdown', () => checkDegradedStartup('\0'))
