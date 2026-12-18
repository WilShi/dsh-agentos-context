import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../src/plugin.js'
import { getOrCreateIdentity } from '../src/context/key-vault.ts'

test('remote route policies survive two real plugin startups on the same database', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-remote-policy-restart-'))
  const previousHome = process.env.OPENCONTEXT_HOME
  const previousRecovery = process.env.AGENTOS_RECOVERY_SECRET
  process.env.OPENCONTEXT_HOME = dir
  process.env.AGENTOS_RECOVERY_SECRET = Buffer.alloc(32, 11).toString('base64url')
  const created = await getOrCreateIdentity({ directory: path.join(dir, 'security'), deviceId: 'device:local', scope: 'local', recoverySecret: process.env.AGENTOS_RECOVERY_SECRET })
  await created.vault.close()
  process.env.AGENTOS_RECOVERY_SECRET = created.recoverySecret
  const warnings = []
  async function startOnce() {
    const tools = [], routes = [], effects = [], handlers = new Map()
    const ctx = {
      logger: { info() {}, warn(...args) { warnings.push(args.join(' ')) } }, credentials: { resolve: async () => undefined, describe: async () => ({ configured: false }) },
      tools: { register(tool) { tools.push(tool); return () => {} } }, agents: {}, agentDefaultModel: {}, systemPrompt: {}, llm: {}, sessions: { get() { return undefined } },
      commands: { register() { return () => {} } }, skills: { register() { return () => {} } }, connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
      settings: { configure() { return () => {} } }, plugin() { return () => {} }, inject(_deps, fn) { fn(ctx); return () => {} },
      on(event, fn) { const rows = handlers.get(event) ?? []; rows.push(fn); handlers.set(event, rows); return () => {} },
      effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
      get(key) { if (key === 'commands') return this.commands; if (key === 'skill') return { register() { return () => {} } }; return this[key] },
    }
    try {
      await apply(ctx, { contextDbPath: path.join(dir, 'context.db'), embeddingBaseUrl: 'http://127.0.0.1:9', distillBaseUrl: 'http://127.0.0.1:9', enableKnowledge: false, enableInsights: false, capturePrompts: false, captureToolResults: false, autoSummarize: false })
      assert.equal(routes.length, 60)
    } finally {
      for (const dispose of effects.reverse()) if (typeof dispose === 'function') await dispose()
    }
  }
  try {
    await startOnce()
    await startOnce()
    assert.equal(warnings.some(line => line.includes('ROUTE_POLICY_FORBIDDEN')), false)
  } finally {
    if (previousHome === undefined) delete process.env.OPENCONTEXT_HOME
    else process.env.OPENCONTEXT_HOME = previousHome
    if (previousRecovery === undefined) delete process.env.AGENTOS_RECOVERY_SECRET
    else process.env.AGENTOS_RECOVERY_SECRET = previousRecovery
    rmSync(dir, { recursive: true, force: true })
  }
})
