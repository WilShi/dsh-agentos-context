import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js'
import { createLocalHarnessAdapter } from '../src/adapters/runtime.ts'
import { createMcpContextServer } from '../src/adapters/mcp.ts'
import { HarnessAdapterError } from '../src/adapters/shared-context.ts'
import { JsonLineStdioServerTransport } from '../src/adapters/mcp-transport.ts'

const flush = () => new Promise(resolve => setImmediate(resolve))
async function waitFor(check, message = 'condition') {
  for (let index = 0; index < 200; index++) {
    const value = check()
    if (value) return value
    await flush()
  }
  throw new Error('Timed out waiting for ' + message)
}

test('raw JSON-RPC enforces initialization, unknown-tool errors and public error DTOs', async () => {
  const runtime = createLocalHarnessAdapter({ dbPath: ':memory:', knowledgeDbPath: ':memory:', defaultScopeId: 'local', harness: 'lifecycle-test' })
  const server = createMcpContextServer(runtime.adapter)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const responses = []
  clientTransport.onmessage = message => { responses.push(message) }
  let writes = 0
  const originalSave = runtime.service.saveMemoryAsync.bind(runtime.service)
  runtime.service.saveMemoryAsync = async (...args) => { writes++; return originalSave(...args) }
  try {
    await server.connect(serverTransport); await clientTransport.start()
    await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    await flush(); assert.equal(responses.length, 0)
    await clientTransport.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_save', arguments: { content: 'pre init must fail' } } })
    const preInit = await waitFor(() => responses.find(item => item.id === 1), 'pre-init rejection')
    assert.equal(preInit.error.code, -32600); assert.equal(preInit.error.data.code, 'NOT_INITIALIZED'); assert.equal(writes, 0)
    await clientTransport.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    assert.equal((await waitFor(() => responses.find(item => item.id === 2))).error.data.code, 'NOT_INITIALIZED')
    await clientTransport.send({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} })
    assert.equal((await waitFor(() => responses.find(item => item.id === 3))).error.data.code, 'NOT_INITIALIZED')
    await clientTransport.send({ jsonrpc: '2.0', id: 4, method: 'ping', params: {} })
    assert.ok((await waitFor(() => responses.find(item => item.id === 4))).result)
    await clientTransport.send({ jsonrpc: '2.0', id: 5, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'raw-test', version: '1.0.0' } } })
    const initialized = await waitFor(() => responses.find(item => item.id === 5), 'initialize response')
    assert.ok(initialized.result.capabilities.resources)
    await clientTransport.send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'memory_save', arguments: { content: 'initialized notification still required' } } })
    assert.equal((await waitFor(() => responses.find(item => item.id === 6))).error.data.code, 'NOT_INITIALIZED'); assert.equal(writes, 0)
    await clientTransport.send({ jsonrpc: '2.0', id: 7, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'duplicate', version: '1.0.0' } } })
    assert.equal((await waitFor(() => responses.find(item => item.id === 7))).error.data.code, 'ALREADY_INITIALIZED')
    const responseCount = responses.length
    await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    await flush(); assert.equal(responses.length, responseCount)
    await clientTransport.send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'memory_save', arguments: { content: 'post init succeeds' } } })
    assert.ok((await waitFor(() => responses.find(item => item.id === 8))).result); assert.equal(writes, 1)
    await clientTransport.send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'unknown_tool', arguments: {} } })
    const unknown = await waitFor(() => responses.find(item => item.id === 9))
    assert.equal(unknown.error.code, -32602); assert.equal(unknown.error.data.code, 'TOOL_NOT_FOUND')
    await clientTransport.send({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 42, arguments: {} } })
    assert.equal((await waitFor(() => responses.find(item => item.id === 10))).error.data.code, 'INVALID_TOOL_NAME')
    const originalSearch = runtime.service.search
    runtime.service.search = () => { throw new Error('/virtual/private.db SQL SELECT sk-1234567890abcdef1234567890abcdef') }
    await clientTransport.send({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'safe' } } })
    const sanitized = await waitFor(() => responses.find(item => item.id === 11))
    const sanitizedText = sanitized.result.content[0].text
    assert.equal(sanitizedText.includes('/virtual/private.db'), false)
    assert.equal(sanitizedText.includes('SELECT'), false)
    assert.equal(sanitizedText.includes('sk-1234567890abcdef'), false)
    assert.equal(JSON.parse(sanitizedText).error.code, 'HARNESS_OPERATION_FAILED')
    runtime.service.search = () => { throw new HarnessAdapterError('SCOPE_FORBIDDEN', 'Scope denied') }
    await clientTransport.send({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'safe' } } })
    const domain = await waitFor(() => responses.find(item => item.id === 12))
    assert.equal(JSON.parse(domain.result.content[0].text).error.code, 'SCOPE_FORBIDDEN')
    runtime.service.search = originalSearch
    await clientTransport.send({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'memory_revise', arguments: { id: 'missing-memory', expectedRevision: 1, content: 'safe revision' } } })
    const missingRevise = await waitFor(() => responses.find(item => item.id === 13))
    assert.equal(JSON.parse(missingRevise.result.content[0].text).error.code, 'NOT_FOUND')
    await clientTransport.send({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'memory_retire', arguments: { id: 'missing-memory', expectedRevision: 1 } } })
    const missingRetire = await waitFor(() => responses.find(item => item.id === 14))
    assert.equal(JSON.parse(missingRetire.result.content[0].text).error.code, 'NOT_FOUND')
    const originalRevise = runtime.service.reviseMemory
    for (const [id, code] of [[15, 'SECRET_REJECTED'], [16, 'PROMPT_INJECTION'], [17, 'ABORTED']]) {
      runtime.service.reviseMemory = () => { throw Object.assign(new Error('sensitive /virtual/private.db SQL secret'), { code }) }
      await clientTransport.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'memory_revise', arguments: { id: 'domain-error', expectedRevision: 1, content: 'safe revision' } } })
      const domainError = await waitFor(() => responses.find(item => item.id === id))
      const errorText = domainError.result.content[0].text
      assert.equal(JSON.parse(errorText).error.code, code)
      assert.equal(errorText.includes('sensitive'), false)
      assert.equal(errorText.includes('/virtual/private.db'), false)
    }
    runtime.service.reviseMemory = originalRevise
  } finally {
    await clientTransport.close(); await server.close(); await runtime.close()
  }
})

test('stdio parse and schema errors return bounded errors and preserve later messages', async () => {
  const runtime = createLocalHarnessAdapter({ dbPath: ':memory:', knowledgeDbPath: ':memory:', defaultScopeId: 'local', harness: 'stdio-error-test' })
  const server = createMcpContextServer(runtime.adapter)
  const input = new PassThrough(), output = new PassThrough()
  let text = ''
  output.on('data', chunk => { text += chunk.toString('utf8') })
  try {
    await server.connect(new JsonLineStdioServerTransport(input, output))
    input.write('{bad json}\n')
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 123 }) + '\n')
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 'ping-1', method: 'ping' }) + '\n')
    await waitFor(() => text.trim().split(/\r?\n/u).length >= 3, 'three stdio responses')
    const responses = text.trim().split(/\r?\n/u).map(line => JSON.parse(line))
    assert.equal(responses[0].id, null); assert.equal(responses[0].error.code, -32700); assert.equal(responses[0].error.data.code, 'PARSE_ERROR')
    assert.equal(responses[1].error.code, -32600); assert.equal(responses[1].error.data.code, 'INVALID_REQUEST')
    assert.ok(responses[2].result)
    assert.equal(text.includes('bad json'), false)
    input.write('Content-Length: 40\r\n')
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 'ping-2', method: 'ping' }) + '\n')
    await waitFor(() => text.trim().split(/\r?\n/u).length >= 5, 'responses after malformed framing')
    const later = text.trim().split(/\r?\n/u).map(line => JSON.parse(line))
    assert.equal(later[3].error.code, -32700)
    assert.ok(later[4].result)
  } finally { await server.close(); await runtime.close() }
})



test('cancelling initialize is ignored instead of deadlocking the connection', async () => {
  const runtime = createLocalHarnessAdapter({ dbPath: ':memory:', knowledgeDbPath: ':memory:', defaultScopeId: 'local', harness: 'initialize-cancel-test' })
  const server = createMcpContextServer(runtime.adapter)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const responses = []
  clientTransport.onmessage = message => { responses.push(message) }
  try {
    await server.connect(serverTransport); await clientTransport.start()
    await clientTransport.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'initialize-cancel', version: '1.0.0' } } })
    await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, reason: 'protocol-forbidden cancellation' } })
    const initialized = await waitFor(() => responses.find(item => item.id === 1), 'initialize completes despite cancellation')
    assert.ok(initialized.result)
    await clientTransport.send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'duplicate', version: '1.0.0' } } })
    const duplicate = await waitFor(() => responses.find(item => item.id === 2))
    assert.equal(duplicate.error.data.code, 'ALREADY_INITIALIZED')
    assert.equal(responses.some(item => item.error?.data?.code === 'INITIALIZATION_IN_PROGRESS'), false)
    await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    await clientTransport.send({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} })
    assert.ok((await waitFor(() => responses.find(item => item.id === 3))).result)
  } finally { await clientTransport.close(); await server.close(); await runtime.close() }
})

test('cancellation suppresses the response but does not pretend to roll back a committed write', async () => {
  const runtime = createLocalHarnessAdapter({ dbPath: ':memory:', knowledgeDbPath: ':memory:', defaultScopeId: 'local', harness: 'cancel-test' })
  const server = createMcpContextServer(runtime.adapter), client = new Client({ name: 'cancel-client', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const originalSave = runtime.service.saveMemoryAsync.bind(runtime.service)
  let committed = false, release
  runtime.service.saveMemoryAsync = async (input, options) => {
    const value = await originalSave(input, { ...options, signal: undefined })
    committed = true
    await new Promise(resolve => { release = resolve })
    return value
  }
  try {
    await server.connect(serverTransport); await client.connect(clientTransport)
    const controller = new AbortController()
    const pending = client.callTool({ name: 'memory_save', arguments: { content: 'committed before cancellation' } }, undefined, { signal: controller.signal })
    await waitFor(() => committed && release, 'commit before cancellation')
    controller.abort()
    await assert.rejects(pending)
    release()
    await flush()
    assert.equal((await runtime.adapter.memory_search({ query: 'committed before cancellation' })).length, 1)
  } finally { await client.close(); await server.close(); await runtime.close() }
})
