import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { apply } from '../src/plugin.js'
import { getOrCreateIdentity } from '../src/context/key-vault.ts'
import { createLocalHarnessAdapter } from '../src/adapters/runtime.ts'
import { runContextCli } from '../src/adapters/cli.ts'
import { createMcpContextServer } from '../src/adapters/mcp.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

async function dshCall(routes, method, payload) {
  const route = routes.find(item => item.path.endsWith('/' + method))
  const response = await route.fetch(new Request('http://127.0.0.1' + route.path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: 'agentos-context/v1/' + method, payload }) }), { peer: { principal: { kind: 'owner', id: 'owner:harness-test' } } })
  const envelope = await response.json()
  if (!envelope.result.ok) throw new Error(envelope.result.error?.code ?? 'DSH_CALL_FAILED')
  return envelope.result.value
}
async function fixture(options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentos-harness-e2e-'))
  process.env.OPENCONTEXT_HOME = dir
  process.env.AGENTOS_RECOVERY_SECRET = Buffer.alloc(32, 23).toString('base64url')
  const identity = await getOrCreateIdentity({ directory: path.join(dir, 'security'), deviceId: 'device:local', scope: 'local', recoverySecret: process.env.AGENTOS_RECOVERY_SECRET })
  await identity.vault.close(); process.env.AGENTOS_RECOVERY_SECRET = identity.recoverySecret
  const routes = [], effects = []
  const ctx = {
    logger: { info() {}, warn() {} }, credentials: { resolve: async () => undefined, describe: async () => ({ configured: false }) }, tools: { register() { return () => {} } }, agents: {}, agentDefaultModel: {}, systemPrompt: {}, llm: {}, sessions: { get() { return undefined } }, commands: { register() { return () => {} } }, skills: { register() { return () => {} } }, connection: { fetch: { register(route) { routes.push(route); return () => {} } } }, settings: { configure() { return () => {} } }, plugin() { return () => {} }, inject(_deps, fn) { fn(ctx); return () => {} }, on() { return () => {} }, effect(fn) { const dispose = fn(); effects.push(dispose); return dispose }, get(key) { if (key === 'commands') return this.commands; if (key === 'skill') return { register() { return () => {} } }; return this[key] },
  }
  const dbPath = path.join(dir, 'context.db'), knowledgeDbPath = path.join(dir, 'dsh-knowledge.db')
  // This fixture verifies cross-adapter memory/knowledge/runtime SHARING, not embedding.
  // BM25 keeps it deterministic and independent of local-model cache state; the local-embedding
  // knowledge path is covered separately by verify-knowledge-semantic-e2e.mjs.
  await apply(ctx, { contextDbPath: dbPath, enableKnowledge: true, enableInsights: false, capturePrompts: false, captureToolResults: false, autoSummarize: false, sourceAutoStart: false, embeddingProvider: 'off' })
  const saved = await dshCall(routes, 'memory/save', { scopeId: 'local', content: 'Harness atlas is green', kind: 'fact' })
  await dshCall(routes, 'document/upload', { scopeId: 'local', filename: 'atlas.md', mimeType: 'text/markdown', content: 'Harness knowledge atlas is green' })
  for (const dispose of effects.reverse()) if (typeof dispose === 'function') await dispose()
  const runtime = createLocalHarnessAdapter({ dbPath, knowledgeDbPath, defaultScopeId: 'local', authorizedScopeIds: options.authorizedScopeIds, harness: 'test' })
  return { dir, dbPath, knowledgeDbPath, saved, runtime }
}
function textResult(result) { if (result.isError) throw new Error('MCP_ERROR: ' + result.content[0]?.text); return JSON.parse(result.content[0].text) }

test('DSH and CLI share memory, knowledge, runtime and health state', async () => {
  const f = await fixture()
  try {
    const hits = await f.runtime.adapter.memory_search({ query: 'atlas' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].id, f.saved.item.id)
    const knowledge = await f.runtime.adapter.knowledge_search({ query: 'atlas', searchMode: 'keyword' })
    assert.ok(knowledge.chunks.length >= 1)
    const prepared = await f.runtime.adapter.context_prepare({ query: 'atlas' })
    assert.ok(prepared.hits >= 1)
    assert.match(prepared.contextBlock, /atlas/u)
    const health = await f.runtime.adapter.health()
    assert.equal(health.integrity.healthy, true)
    assert.equal(health.runtime.state, 'SafeStopped')
    const cliLines = []
    const cli = await runContextCli({ adapter: f.runtime.adapter, argv: ['memory_search', JSON.stringify({ query: 'atlas' })], write: line => cliLines.push(line) })
    assert.equal(cli.ok, true)
    assert.equal(cli.value[0].id, f.saved.item.id)
    assert.equal(JSON.parse(cliLines[0]).value[0].id, f.saved.item.id)
    const saved = await runContextCli({ adapter: f.runtime.adapter, argv: ['memory_save', JSON.stringify({ content: 'CLI delta is blue', kind: 'fact' })] })
    assert.equal(saved.ok, true)
    const revised = await runContextCli({ adapter: f.runtime.adapter, argv: ['memory_revise', JSON.stringify({ id: saved.value.id, expectedRevision: saved.value.revision, content: 'CLI delta is revised' })] })
    assert.equal(revised.ok, true)
    const retired = await runContextCli({ adapter: f.runtime.adapter, argv: ['memory_retire', JSON.stringify({ id: saved.value.id, expectedRevision: revised.value.revision, reason: 'CLI test cleanup' })] })
    assert.equal(retired.ok, true)
    assert.equal((await f.runtime.adapter.memory_search({ query: 'delta' })).length, 0)
    assert.throws(() => f.runtime.adapter.scope('other'), { code: 'SCOPE_FORBIDDEN' })
  } finally { await f.runtime.close(); await rm(f.dir, { recursive: true, force: true }) }
})

test('MCP stdio-compatible tools expose the same state and writes through InMemoryTransport', async () => {
  const f = await fixture()
  const server = createMcpContextServer(f.runtime.adapter), client = new Client({ name: 'harness-test-client', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const tools = await client.listTools()
    assert.deepEqual(new Set(tools.tools.map(tool => tool.name)), new Set(['memory_save', 'memory_search', 'memory_revise', 'memory_retire', 'knowledge_search', 'context_prepare', 'runtime_state', 'health']))
    const saved = textResult(await client.callTool({ name: 'memory_save', arguments: { content: 'MCP gamma is yellow', kind: 'fact' } }))
    assert.ok(saved.id)
    const hits = textResult(await client.callTool({ name: 'memory_search', arguments: { query: 'atlas' } }))
    assert.equal(hits[0].id, f.saved.item.id)
    const knowledge = textResult(await client.callTool({ name: 'knowledge_search', arguments: { query: 'atlas', searchMode: 'keyword' } }))
    assert.ok(knowledge.chunks.length >= 1)
    const prepared = textResult(await client.callTool({ name: 'context_prepare', arguments: { query: 'atlas' } }))
    assert.ok(prepared.hits >= 1)
    const runtime = textResult(await client.callTool({ name: 'runtime_state', arguments: {} }))
    assert.equal(runtime.state, 'SafeStopped')
    const health = textResult(await client.callTool({ name: 'health', arguments: {} }))
    assert.equal(health.integrity.healthy, true)
    assert.equal(client.getServerCapabilities()?.resources?.listChanged, false)
    const templates = await client.listResourceTemplates()
    assert.deepEqual(new Set(templates.resourceTemplates.map(item => item.uriTemplate)), new Set(['agentos://memory/{scopeId}/{memoryId}', 'agentos://knowledge/{scopeId}/{documentId}']))
    const resources = await client.listResources()
    const memoryUri = 'agentos://memory/local/' + encodeURIComponent(f.saved.item.id)
    assert.ok(resources.resources.some(item => item.uri === memoryUri))
    const memoryResource = await client.readResource({ uri: memoryUri })
    assert.equal(memoryResource.contents[0].text, 'Harness atlas is green')
    const documents = await f.runtime.knowledge.listDocuments({ scopeId: 'local', userId: 'local', limit: 10 })
    const documentUri = 'agentos://knowledge/local/' + encodeURIComponent(documents.documents[0].id)
    assert.ok(resources.resources.some(item => item.uri === documentUri))
    const documentResource = await client.readResource({ uri: documentUri })
    assert.match(documentResource.contents[0].text, /Harness knowledge atlas is green/u)
    const scopesResource = await client.readResource({ uri: 'agentos://scopes' })
    assert.deepEqual(JSON.parse(scopesResource.contents[0].text).authorizedScopeIds, ['local'])
    await assert.rejects(client.readResource({ uri: 'agentos://memory/local/not-found' }), error => error?.data?.code === 'RESOURCE_NOT_FOUND')
    assert.equal((await f.runtime.adapter.memory_search({ query: 'gamma' })).length, 1)
  } finally { await client.close(); await server.close(); await f.runtime.close(); await rm(f.dir, { recursive: true, force: true }) }
})

test('MCP client permissions are startup-bound, paginated and isolated', async () => {
  const f = await fixture({ authorizedScopeIds: ['local', 'other'] })
  const serverA = createMcpContextServer(f.runtime.adapter, { clientId: 'client-a', authorizedScopeIds: ['local'], allowWrites: false, resourcePageSize: 1 })
  const serverB = createMcpContextServer(f.runtime.adapter, { clientId: 'client-b', authorizedScopeIds: ['other'], allowWrites: true })
  const clientA = new Client({ name: 'untrusted-name-a', version: '1.0.0' }), clientB = new Client({ name: 'untrusted-name-b', version: '1.0.0' })
  const [transportA, serverTransportA] = InMemoryTransport.createLinkedPair(), [transportB, serverTransportB] = InMemoryTransport.createLinkedPair()
  try {
    const otherSaved = await f.runtime.adapter.memory_save({ scopeId: 'other', content: 'Other scope violet', kind: 'fact' })
    const otherId = otherSaved.id ?? otherSaved.item?.id
    assert.ok(otherId)
    const viewA = f.runtime.adapter.forClient({ clientId: 'view-a', authorizedScopeIds: ['local'], allowWrites: false })
    const viewB = f.runtime.adapter.forClient({ clientId: 'view-b', authorizedScopeIds: ['other'] })
    viewA.ephemeralState.set('marker', 'a')
    assert.equal(viewB.ephemeralState.has('marker'), false)
    assert.equal(viewA.forClient({ clientId: 'view-a-child', allowWrites: true }).allowWrites, false)
    assert.throws(() => viewA.forClient({ clientId: 'widening', authorizedScopeIds: ['other'] }), { code: 'SCOPE_FORBIDDEN' })
    await assert.rejects(viewA.memory_save({ content: 'Read only write attempt' }), { code: 'WRITE_FORBIDDEN' })
    const cancelled = new AbortController(); cancelled.abort()
    await assert.rejects(viewA.resources_list({}, { signal: cancelled.signal }), { code: 'ABORTED' })
    await serverA.connect(serverTransportA); await serverB.connect(serverTransportB)
    await clientA.connect(transportA); await clientB.connect(transportB)
    assert.equal(clientA.getServerCapabilities()?.resources?.listChanged, false)
    assert.equal(clientA.getServerCapabilities()?.resources?.subscribe, undefined)
    const toolsA = await clientA.listTools(), toolsB = await clientB.listTools()
    assert.deepEqual(new Set(toolsA.tools.map(tool => tool.name)), new Set(['memory_search', 'knowledge_search', 'context_prepare', 'runtime_state', 'health']))
    assert.ok(toolsB.tools.some(tool => tool.name === 'memory_save'))
    await assert.rejects(clientA.callTool({ name: 'memory_save', arguments: { content: 'Must not be written' } }), error => error?.code === -32602 && error?.data?.code === 'TOOL_NOT_FOUND')
    assert.equal((await f.runtime.adapter.memory_search({ query: 'Must not be written' })).length, 0)
    const localUri = 'agentos://memory/local/' + encodeURIComponent(f.saved.item.id)
    const otherUri = 'agentos://memory/other/' + encodeURIComponent(otherId)
    const uris = []
    let cursor, pages = 0
    do {
      const page = await clientA.listResources(cursor ? { cursor } : {})
      uris.push(...page.resources.map(item => item.uri))
      cursor = page.nextCursor
      pages++
      assert.ok(pages < 20)
    } while (cursor)
    assert.ok(pages > 1)
    assert.equal(new Set(uris).size, uris.length)
    assert.ok(uris.includes(localUri))
    assert.equal(uris.includes(otherUri), false)
    await assert.rejects(clientA.listResources({ cursor: 'not-a-valid-cursor' }), error => error?.data?.code === 'INVALID_CURSOR')
    await assert.rejects(clientA.readResource({ uri: otherUri }), error => error?.data?.code === 'SCOPE_FORBIDDEN')
    await assert.rejects(clientA.readResource({ uri: localUri + '?scopeId=other' }), error => error?.data?.code === 'INVALID_RESOURCE_URI')
    const otherResource = await clientB.readResource({ uri: otherUri })
    assert.equal(otherResource.contents[0].text, 'Other scope violet')
    await assert.rejects(clientB.readResource({ uri: localUri }), error => error?.data?.code === 'SCOPE_FORBIDDEN')
    const savedB = textResult(await clientB.callTool({ name: 'memory_save', arguments: { scopeId: 'other', content: 'Client B allowed write', kind: 'fact' } }))
    assert.ok(savedB.id)
    const scopeView = await clientA.readResource({ uri: 'agentos://scopes' })
    assert.deepEqual(JSON.parse(scopeView.contents[0].text).authorizedScopeIds, ['local'])
  } finally {
    await clientA.close(); await clientB.close(); await serverA.close(); await serverB.close()
    await f.runtime.close(); await rm(f.dir, { recursive: true, force: true })
  }
})
