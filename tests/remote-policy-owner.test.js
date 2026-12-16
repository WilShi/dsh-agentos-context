import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../src/plugin.js'
import { getOrCreateIdentity } from '../src/context/key-vault.ts'

test('DSH owner verify-key uses the owner policy and loopback destination across restarts', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-owner-policy-'))
  const previousHome = process.env.OPENCONTEXT_HOME, previousRecovery = process.env.AGENTOS_RECOVERY_SECRET
  process.env.OPENCONTEXT_HOME = dir
  process.env.AGENTOS_RECOVERY_SECRET = Buffer.alloc(32, 11).toString('base64url')
  const created = await getOrCreateIdentity({ directory: path.join(dir, 'security'), deviceId: 'device:local', scope: 'local', recoverySecret: process.env.AGENTOS_RECOVERY_SECRET })
  await created.vault.close()
  process.env.AGENTOS_RECOVERY_SECRET = created.recoverySecret
  let requests = 0
  const gateway = http.createServer((req, res) => {
    if (req.url !== '/llm-service/v1/bge/embeddings') { res.writeHead(404); res.end(); return }
    requests++
    req.on('data', () => {})
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ embedding: Array(384).fill(0) }] })) })
  })
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + gateway.address().port + '/llm-service/v1'
  const warnings = []
  async function startOnce() {
    const routes = [], effects = []
    const ctx = {
      logger: { info() {}, warn(...args) { warnings.push(args.join(' ')) } }, credentials: { resolve: async () => ({ value: 'synthetic-key' }), describe: async () => ({ configured: true }) },
      tools: { register() { return () => {} } }, agents: {}, agentDefaultModel: {}, systemPrompt: {}, llm: {}, sessions: { get() { return undefined } },
      commands: { register() { return () => {} } }, skills: { register() { return () => {} } }, connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
      settings: { configure() { return () => {} } }, plugin() { return () => {} }, inject(_deps, fn) { fn(ctx); return () => {} },
      on() { return () => {} }, effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
      get(key) { if (key === 'commands') return this.commands; if (key === 'skill') return { register() { return () => {} } }; return this[key] },
    }
    try {
      await apply(ctx, { contextDbPath: path.join(dir, 'context.db'), embeddingBaseUrl: base, distillBaseUrl: base, enableKnowledge: false, enableInsights: false, capturePrompts: false, captureToolResults: false, autoSummarize: false })
      const route = routes.find(item => item.path.endsWith('/verify-key'))
      const response = await route.fetch(new Request('http://127.0.0.1/api/agentos-context/v1/verify-key', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'owner-verify', method: 'agentos-context/v1/verify-key', payload: { apiKey: 'synthetic-key' } }) }), { peer: { principal: { kind: 'owner' } } })
      const envelope = await response.json()
      assert.equal(envelope.result.ok, true)
      assert.equal(envelope.result.value.ok, true)
      assert.equal(envelope.result.value.dimensions, 384)
      const denied = await route.fetch(new Request('http://127.0.0.1/api/agentos-context/v1/verify-key', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'guest-verify', method: 'agentos-context/v1/verify-key', payload: { apiKey: 'synthetic-key' } }) }), { peer: { principal: { kind: 'guest' } } })
      const deniedEnvelope = await denied.json()
      assert.equal(deniedEnvelope.result.ok, false)
      assert.equal(deniedEnvelope.result.error.code, 'UNAUTHENTICATED')
    } finally { for (const dispose of effects.reverse()) if (typeof dispose === 'function') await dispose() }
  }
  try {
    await startOnce()
    await startOnce()
    assert.equal(requests, 2)
    assert.equal(warnings.some(line => line.includes('ROUTE_POLICY_FORBIDDEN') || line.includes('ROUTE_DESTINATION_FORBIDDEN')), false)
  } finally {
    await new Promise(resolve => gateway.close(resolve))
    if (previousHome === undefined) delete process.env.OPENCONTEXT_HOME; else process.env.OPENCONTEXT_HOME = previousHome
    if (previousRecovery === undefined) delete process.env.AGENTOS_RECOVERY_SECRET; else process.env.AGENTOS_RECOVERY_SECRET = previousRecovery
    rmSync(dir, { recursive: true, force: true })
  }
})
