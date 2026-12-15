import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalHost } from '../desktop/local-host.mjs'

test('remoteBase policies admit actual tuning and health_check effects', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-remote-purpose-'))
  const requests = []
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) {}
    requests.push(req.url)
    res.setHeader('content-type', 'application/json')
    if (req.url === '/models') { res.end(JSON.stringify({ data: [{ id: 'test-model' }] })); return }
    if (req.url === '/chat/completions') {
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ memories: [{ content: 'User prefers concise answers', kind: 'preference', layer: 'semantic', importance: 0.7 }], entities: [], relations: [] }) } }] }))
      return
    }
    if (req.url === '/bge/embeddings') { res.end(JSON.stringify({ data: [{ embedding: [0.1] }] })); return }
    res.statusCode = 404; res.end('{}')
  })
  let host
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + server.address().port
    host = await createLocalHost({ dataDir: dir, credentials: { resolve: async () => ({ value: 'test-key' }), describe: async () => ({ configured: true }) }, config: {
      embeddingBaseUrl: base, distillBaseUrl: base, embeddingProvider: 'off', embeddingModel: 'test-model', distillModel: 'test-model', answerModel: 'test-model', apiKeyEnv: 'TEST_KEY', allowRemoteModels: true, sourceAutoStart: false,
    } })
    const distilled = await host.rpc('memory/distill', { scopeId: 'local:desktop', content: 'User prefers concise answers', kind: 'preference', layer: 'semantic' })
    assert.equal(distilled.ok, true)
    assert.equal(distilled.value.items.length, 1)
    const verified = await host.rpc('verify-key', { apiKey: 'test-key' })
    assert.equal(verified.value.ok, true)
    assert.equal(verified.value.dimensions, 1)
    assert.ok(requests.includes('/chat/completions'))
    assert.ok(requests.includes('/bge/embeddings'))
  } finally {
    await host?.close()
    await new Promise(resolve => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})
