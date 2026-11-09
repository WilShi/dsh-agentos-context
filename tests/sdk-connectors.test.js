import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createAgentOSMemoryClient } from '../src/sdk.js'
import { createFileConnector } from '../src/connectors/file-connector.js'
import { createHttpConnector } from '../src/connectors/http-connector.js'
import { createContextStore } from '../src/context/store.js'
import { createContextService } from '../src/context/service.js'
import { createContextRpcHandler } from '../src/context/rpc-service.js'

test('SDK supports transport, search, review and consolidation methods', async () => {
  const calls = []
  const client = createAgentOSMemoryClient({ transport: async (endpoint, input) => { calls.push({ endpoint, input }); return { ok: true } } })
  await client.searchMemories({ scopeId: 'local:test', query: '偏好' })
  await client.reviewMemory({ scopeId: 'local:test', id: 'memory:1', action: 'confirm', expectedRevision: 1, reason: 'ok' })
  await client.consolidate({ scopeId: 'local:test' })
  await client.health()
  await client.backup({ name: 'verify.db' })
  assert.deepEqual(calls.map(call => call.endpoint), ['memory/search', 'memory/review', 'consolidation/run', 'ops/health', 'ops/backup'])
  await client.close()
  await assert.rejects(client.metrics(), { code: 'SDK_CLOSED' })
})

test('SDK uses authenticated HTTP transport and rejects remote plaintext', async () => {
  assert.throws(() => createAgentOSMemoryClient({ baseUrl: 'http://example.com' }), { code: 'REMOTE_HTTP_REQUIRES_HTTPS' })
  let request
  const client = createAgentOSMemoryClient({
    baseUrl: 'http://127.0.0.1:52119', token: 'test-token',
    fetch: async (url, options) => {
      request = { url, options }
      return { ok: true, json: async () => ({ ok: true, value: { items: [] } }) }
    },
  })
  const result = await client.searchMemories({ scopeId: 'local:test', query: 'preference' })
  assert.deepEqual(result, { items: [] })
  assert.equal(request.url, 'http://127.0.0.1:52119/agentos-api/agentos-context/v1/memory/search')
  assert.equal(request.options.headers.authorization, 'Bearer test-token')
  await client.close()
})

test('file connector prevents traversal and captures bounded text', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'agentos-sdk-'))
  await writeFile(path.join(root, 'note.txt'), '用户偏好简洁回答')
  const connector = createFileConnector({ root })
  assert.equal(await connector.readText('note.txt'), '用户偏好简洁回答')
  await assert.rejects(connector.readText('../outside.txt'), { code: 'PATH_OUTSIDE_ROOT' })
  const calls = []
  await connector.capture({ path: 'note.txt', scopeId: 'local:test', backend: { captureSource: async input => { calls.push(input); return input } } })
  assert.equal(calls[0].sourceType, 'file')
})

test('HTTP connector enforces allowlist, size and secret-free URLs', async () => {
  const connector = createHttpConnector({
    allowedHosts: ['example.com'],
    fetcher: async () => ({ ok: true, status: 200, headers: new Map([['content-type', 'text/plain']]), text: async () => 'User prefers concise answers' }),
  })
  const result = await connector.getText('https://example.com/doc?token=secret&a=1')
  assert.equal(result.content, 'User prefers concise answers')
  assert.equal(result.url.includes('token='), false)
  await assert.rejects(connector.getText('https://other.example/doc'), { code: 'HOST_NOT_ALLOWED' })
  const limited = createHttpConnector({ allowedHosts: ['example.com'], maxBytes: 2, fetcher: async () => ({ ok: true, status: 200, headers: new Map(), text: async () => 'too large' }) })
  await assert.rejects(limited.getText('https://example.com/doc'), { code: 'CONNECTOR_LIMIT' })
})

test('authenticated memory/search RPC returns service hits', async () => {
  const store = createContextStore({ dbPath: ':memory:' })
  const service = createContextService({ store, legacy: { list: async () => [], get: async () => [], search: async () => [], dispose: async () => {} }, config: {}, defaultScope: () => 'local:test' })
  service.saveMemory({ scopeId: 'local:test', content: 'User prefers concise answers', kind: 'preference' })
  const handler = createContextRpcHandler({ service, credentials: {}, config: {}, distiller: {}, sessions: undefined })
  const result = await handler('memory/search', { scopeId: 'local:test', query: 'concise answers', limit: 3 }, new AbortController().signal)
  assert.equal(result.items.length, 1)
  await service.close()
})
