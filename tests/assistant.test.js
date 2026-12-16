import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createAssistant, ASSISTANT_TOOLS } from '../src/context/assistant.ts'

async function mockGateway(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    const out = handler(req.url, body)
    res.writeHead(out.status ?? 200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(out.body))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return { base: 'http://127.0.0.1:' + server.address().port, close: () => new Promise(r => server.close(r)) }
}
const config = base => ({ baseUrl: base, apiKeyEnv: 'ASSISTANT_TEST_KEY', model: 'test-chat', timeoutMs: 10000, maxTokens: 512, allowRemoteModels: false })

test('assistant executes read tools and answers from real results', async () => {
  process.env.ASSISTANT_TEST_KEY = 'test-key'
  const gw = await mockGateway((url, body) => {
    if (url === '/models') return { body: { data: [{ id: 'test-chat' }] } }
    const hasToolResult = (body.messages ?? []).some(m => m.role === 'tool')
    if (hasToolResult) return { body: { choices: [{ message: { content: '找到 1 条关于 Aurora 的记忆。' } }] } }
    return { body: { choices: [{ message: { content: '', tool_calls: [{ function: { name: 'memory_search', arguments: JSON.stringify({ query: 'Aurora' }) } }] } }] } }
  })
  const executed = []
  const assistant = createAssistant({}, config(gw.base), { execute: async (tool, args) => { executed.push({ tool, args }); return { items: [{ id: 'memory:1', content: 'Aurora 发布窗口周五' }] } }, audit: () => {} })
  try {
    const result = await assistant.chat({ scopeId: 'local', message: '帮我找 Aurora 的记忆' })
    assert.equal(result.actions.length, 1)
    assert.equal(result.actions[0].tool, 'memory_search')
    assert.equal(executed[0].args.query, 'Aurora')
    assert.match(result.reply, /Aurora/)
    assert.equal(result.proposals.length, 0)
  } finally { await gw.close(); delete process.env.ASSISTANT_TEST_KEY }
})

test('assistant proposes write/destructive actions and requires confirmation to execute', async () => {
  process.env.ASSISTANT_TEST_KEY = 'test-key'
  const gw = await mockGateway((url, body) => {
    if (url === '/models') return { body: { data: [{ id: 'test-chat' }] } }
    const hasToolResult = (body.messages ?? []).some(m => m.role === 'tool')
    if (hasToolResult) return { body: { choices: [{ message: { content: '我建议记住这条内容，请确认。' } }] } }
    return { body: { choices: [{ message: { content: '', tool_calls: [{ function: { name: 'memory_save', arguments: JSON.stringify({ content: '用户偏好深色模式' }) } }, { function: { name: 'memory_retire', arguments: JSON.stringify({ id: 'memory:9', reason: '过时' }) } }] } }] } }
  })
  const executed = []
  const assistant = createAssistant({}, config(gw.base), { execute: async (tool, args) => { executed.push({ tool, args }); return { ok: true } } })
  try {
    const result = await assistant.chat({ scopeId: 'local', message: '记住我喜欢深色模式，并停用记忆9' })
    assert.equal(result.actions.length, 0, 'write/destructive not auto-executed')
    assert.equal(result.proposals.length, 2)
    const save = result.proposals.find(p => p.tool === 'memory_save')
    const retire = result.proposals.find(p => p.tool === 'memory_retire')
    assert.equal(save.risk, 'write')
    assert.equal(retire.risk, 'destructive')
    await assert.rejects(assistant.confirm({ scopeId: 'local', proposal: retire }), { code: 'ASSISTANT_CONFIRMATION_REQUIRED' })
    await assert.rejects(assistant.confirm({ scopeId: 'local', proposal: retire, confirmation: '错误' }), { code: 'ASSISTANT_CONFIRMATION_REQUIRED' })
    const confirmed = await assistant.confirm({ scopeId: 'local', proposal: retire, confirmation: '停止召回' })
    assert.equal(confirmed.result.ok, true)
    assert.ok(executed.some(e => e.tool === 'memory_retire'))
    assert.ok(!executed.some(e => e.tool === 'memory_save'), 'save not executed without confirm')
    await assistant.confirm({ scopeId: 'local', proposal: save })
    assert.ok(executed.some(e => e.tool === 'memory_save'))
  } finally { await gw.close(); delete process.env.ASSISTANT_TEST_KEY }
})

test('assistant fails with actionable setup hint when no key configured', async () => {
  delete process.env.ASSISTANT_TEST_KEY
  const assistant = createAssistant({}, config('http://127.0.0.1:1'), { execute: async () => ({}) })
  await assert.rejects(assistant.chat({ scopeId: 'local', message: '你好' }), { code: 'ASSISTANT_KEY_MISSING' })
})

test('assistant tool whitelist excludes permission-changing operations', () => {
  const names = ASSISTANT_TOOLS.map(t => t.name)
  for (const forbidden of ['sources/grant-directory', 'sources/revoke-directory', 'sources/grant-cloud', 'models/retire', 'memory/import']) {
    assert.ok(!names.includes(forbidden), forbidden + ' must not be an assistant tool')
  }
  assert.ok(ASSISTANT_TOOLS.every(t => ['read', 'write', 'destructive'].includes(t.risk)))
})

test('assistant rejects unknown tools proposed by the model', async () => {
  process.env.ASSISTANT_TEST_KEY = 'test-key'
  const gw = await mockGateway((url, body) => {
    if (url === '/models') return { body: { data: [{ id: 'test-chat' }] } }
    const hasToolResult = (body.messages ?? []).some(m => m.role === 'tool')
    if (hasToolResult) return { body: { choices: [{ message: { content: '该操作不在我的能力范围内。' } }] } }
    return { body: { choices: [{ message: { content: '', tool_calls: [{ function: { name: 'sources/grant-cloud', arguments: '{}' } }] } }] } }
  })
  const executed = []
  const assistant = createAssistant({}, config(gw.base), { execute: async (tool) => { executed.push(tool); return {} } })
  try {
    const result = await assistant.chat({ scopeId: 'local', message: '授权云端处理' })
    assert.equal(executed.length, 0, 'forbidden tool never executed')
    assert.equal(result.proposals.length, 0)
  } finally { await gw.close(); delete process.env.ASSISTANT_TEST_KEY }
})
