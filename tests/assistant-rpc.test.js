import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalHost } from '../desktop/local-host.mjs'

test('assistant/chat runs through RPC authorization, executes read tools and proposes writes', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-assistant-rpc-'))
  const chatCalls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    res.setHeader('content-type', 'application/json')
    if (req.url === '/models') { res.end(JSON.stringify({ data: [{ id: 'test-model' }] })); return }
    if (req.url === '/chat/completions') {
      chatCalls.push(body)
      const hasToolResult = (body.messages ?? []).some(m => m.role === 'tool')
      if (hasToolResult) { res.end(JSON.stringify({ choices: [{ message: { content: '系统当前 Running，找到相关记忆。' } }] })); return }
      res.end(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ function: { name: 'runtime_get', arguments: '{}' } }, { function: { name: 'memory_save', arguments: JSON.stringify({ content: '用户喜欢简洁回答', kind: 'preference' }) } }] } }] }))
      return
    }
    res.statusCode = 404; res.end('{}')
  })
  let host
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + server.address().port
    host = await createLocalHost({ dataDir: dir, credentials: { resolve: async () => ({ value: 'test-key' }), describe: async () => ({ configured: true }) }, config: {
      embeddingBaseUrl: base, distillBaseUrl: base, embeddingProvider: 'off', embeddingModel: 'test-model', distillModel: 'test-model', answerModel: 'test-model', apiKeyEnv: 'TEST_KEY', allowRemoteModels: true, sourceAutoStart: false, enableKnowledge: false,
    } })
    const chat = await host.rpc('assistant/chat', { scopeId: 'local:desktop', message: '系统状态如何？顺便记住我喜欢简洁回答' })
    assert.equal(chat.ok, true, JSON.stringify(chat.error))
    assert.equal(chat.value.actions.length, 1)
    assert.equal(chat.value.actions[0].tool, 'runtime_get')
    assert.equal(chat.value.actions[0].result.state, 'Running')
    assert.equal(chat.value.proposals.length, 1)
    assert.equal(chat.value.proposals[0].tool, 'memory_save')
    assert.match(chat.value.reply, /Running/)
    const proposal = chat.value.proposals[0]
    const confirmed = await host.rpc('assistant/confirm', { scopeId: 'local:desktop', proposal })
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed.error))
    const listed = await host.rpc('memories', { scopeId: 'local:desktop', lifecycle: 'candidate', limit: 50 })
    assert.ok((listed.value.items ?? []).some(i => /简洁/.test(i.content)), 'confirmed memory saved as reviewable candidate')
  } finally {
    await host?.close()
    await new Promise(resolve => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('assistant/chat without a configured model returns an actionable setup error', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-assistant-nokey-'))
  let host
  try {
    host = await createLocalHost({ dataDir: dir, credentials: { resolve: async () => undefined, describe: async () => ({ configured: false }) }, config: { embeddingProvider: 'off', sourceAutoStart: false, enableKnowledge: false, apiKeyEnv: 'TEST_KEY_ABSENT' } })
    const chat = await host.rpc('assistant/chat', { scopeId: 'local:desktop', message: '你好' })
    assert.equal(chat.ok, false)
    assert.ok(['ASSISTANT_KEY_MISSING', 'ASSISTANT_NETWORK', 'STORE_UNAVAILABLE'].includes(chat.error.code) || chat.error.details?.causeCode === 'ASSISTANT_KEY_MISSING', JSON.stringify(chat.error))
  } finally {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
