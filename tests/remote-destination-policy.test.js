import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalHost } from '../desktop/local-host.mjs'
import { openSqlite } from '../src/context/sqlite.js'
import { createLegacyDirectPrincipal, createRpcEffectManifest } from '../src/context/authorization.ts'

function gateway(text, requests) {
  return http.createServer(async (req, res) => {
    for await (const _chunk of req) {}
    requests.push(req.url)
    res.setHeader('content-type', 'application/json')
    if (req.url === '/models') { res.end(JSON.stringify({ data: [{ id: 'test-model' }] })); return }
    if (req.url === '/chat/completions') { res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ memories: [{ content: text, kind: 'preference', layer: 'semantic', importance: 0.7 }], entities: [], relations: [] }) } }] })); return }
    if (req.url === '/bge/embeddings') { res.end(JSON.stringify({ data: [{ embedding: [0.1] }] })); return }
    res.statusCode = 404; res.end('{}')
  })
}
async function listen(server) { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return 'http://127.0.0.1:' + server.address().port }
function hostOptions(dir, config) { return { dataDir: dir, credentials: { resolve: async () => ({ value: 'test-key' }), describe: async () => ({ configured: true }) }, config: { embeddingProvider: 'off', embeddingModel: 'test-model', distillModel: 'test-model', answerModel: 'test-model', apiKeyEnv: 'TEST_KEY', allowRemoteModels: true, sourceAutoStart: false, ...config } } }
function outbox(dir) { const db = openSqlite(path.join(dir, 'context.db')); const rows = db.all('SELECT kind,status,result_json FROM ctx_rpc_route_outbox'); db.close(); return rows }
function succeeded(rows, kind) { return rows.some(row => row.kind === kind && row.status === 'completed' && JSON.parse(row.result_json).state === 'succeeded') }

test('embedding-only remoteBase still requires grant and records succeeded outbox', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-remote-embedding-only-')), requests = [], server = gateway('from-embedding', requests)
  let host
  try {
    const base = await listen(server)
    host = await createLocalHost(hostOptions(dir, { embeddingBaseUrl: base, distillBaseUrl: '' }))
    const result = await host.rpc('memory/distill', { scopeId: 'local:desktop', content: 'synthetic preference' })
    assert.equal(result.ok, true)
    assert.equal(result.value.items[0].content, 'from-embedding')
    const verified = await host.rpc('verify-key', { apiKey: 'test-key' })
    assert.equal(verified.value.ok, true)
    const rows = outbox(dir)
    assert.ok(succeeded(rows, 'memory/distill'))
    assert.ok(succeeded(rows, 'verify-key'))
    const manifest = createRpcEffectManifest({ principal: createLegacyDirectPrincipal(), endpoint: 'verify-key', payload: { apiKey: 'test' }, destination: { kind: 'loopback', canonical_uri: base, account: '', project: '', region: '' } })
    assert.equal(manifest.effects[0].purpose, 'health_check')
  } finally { await host?.close(); await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }) }
})

test('different embedding and distill destinations each use their own authorized endpoint', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-remote-two-destinations-')), embeddingRequests = [], distillRequests = [], embedding = gateway('from-embedding', embeddingRequests), distill = gateway('from-distill', distillRequests)
  let host
  try {
    const embeddingBase = await listen(embedding), distillBase = await listen(distill)
    host = await createLocalHost(hostOptions(dir, { embeddingBaseUrl: embeddingBase, distillBaseUrl: distillBase }))
    const result = await host.rpc('memory/distill', { scopeId: 'local:desktop', content: 'synthetic preference' })
    assert.equal(result.ok, true)
    assert.equal(result.value.items[0].content, 'from-distill')
    const verified = await host.rpc('verify-key', { apiKey: 'test-key' })
    assert.equal(verified.value.ok, true)
    assert.ok(distillRequests.includes('/chat/completions'))
    assert.ok(embeddingRequests.includes('/bge/embeddings'))
    assert.equal(embeddingRequests.includes('/chat/completions'), false)
    assert.equal(distillRequests.includes('/bge/embeddings'), false)
    const rows = outbox(dir)
    assert.ok(succeeded(rows, 'memory/distill'))
    assert.ok(succeeded(rows, 'verify-key'))
  } finally { await host?.close(); await new Promise(resolve => embedding.close(resolve)); await new Promise(resolve => distill.close(resolve)); rmSync(dir, { recursive: true, force: true }) }
})
