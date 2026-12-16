import assert from 'node:assert/strict'
if (!process.env.AGENTOS_RECOVERY_SECRET) process.env.AGENTOS_RECOVERY_SECRET = Buffer.alloc(32, 19).toString('base64url')
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { LibKnowledgeStore } from '../src/knowledge-store.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const exec = promisify(execFile)
const dir = await mkdtemp(path.join(os.tmpdir(), 'agentos-built-harness-'))
const dbPath = path.join(dir, 'context.db'), knowledgeDbPath = path.join(dir, 'dsh-knowledge.db')
const env = { ...process.env, OPENCONTEXT_HOME: dir, OPENCONTEXT_CONTEXT_DB_PATH: dbPath, AGENTOS_SCOPE_ID: 'local', AGENTOS_AUTHORIZED_SCOPES: 'local', AGENTOS_ENABLE_KNOWLEDGE: 'true', NODE_NO_WARNINGS: '1' }
const cliExecutable = process.platform === 'win32' ? process.execPath : path.join(root, 'lib/cli.js')
const cliPrefix = process.platform === 'win32' ? [path.join(root, 'lib/cli.js')] : []
async function cli(command, input = {}) {
  const result = await exec(cliExecutable, [...cliPrefix, command, JSON.stringify(input)], { cwd: root, env, timeout: 120000, maxBuffer: 8 * 1024 * 1024 })
  const lines = result.stdout.trim().split(/\r?\n/u).filter(Boolean)
  const output = JSON.parse(lines.at(-1))
  assert.equal(output.ok, true, JSON.stringify(output))
  return output.value
}
function textResult(result) { if (result.isError) throw new Error(result.content[0]?.text ?? 'MCP_ERROR'); return JSON.parse(result.content[0].text) }
let client, readOnlyClient, rawChild
async function waitForOutput(check, description) {
  for (let index = 0; index < 500; index++) {
    const value = check()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out: ' + description)
}
try {
  const knowledge = new LibKnowledgeStore({ dbPath: knowledgeDbPath, forceBuiltin: true, provider: null })
  await knowledge.uploadDocument({ scopeId: 'local', userId: 'local', filename: 'harness.md', mimeType: 'text/markdown', content: 'Built harness knowledge atlas is green', metadata: { synthetic: true } })
  await knowledge.close()
  const saved = await cli('memory_save', { content: 'Built CLI atlas is green', kind: 'fact' })
  const found = await cli('memory_search', { query: 'atlas' })
  assert.equal(found[0].id, saved.id)
  const prepared = await cli('context_prepare', { query: 'atlas' })
  assert.ok(prepared.hits >= 1)
  const runtime = await cli('runtime_state')
  assert.equal(runtime.state, 'Running')
  const health = await cli('health')
  assert.equal(health.integrity.healthy, true)
  const capabilities = await cli('capabilities')
  assert.equal(capabilities.allowWrites, true)
  assert.equal(capabilities.resources.list, true)
  const cliResources = await cli('resources_list', { limit: 100 })
  const cliMemoryUri = 'agentos://memory/local/' + encodeURIComponent(saved.id)
  assert.ok(cliResources.resources.some(item => item.uri === cliMemoryUri))
  const cliResource = await cli('resource_read', { uri: cliMemoryUri })
  assert.equal(cliResource.contents[0].text, 'Built CLI atlas is green')
  const transport = new StdioClientTransport({ command: process.platform === 'win32' ? process.execPath : path.join(root, 'lib/mcp.js'), args: process.platform === 'win32' ? [path.join(root, 'lib/mcp.js')] : [], cwd: root, env })
  client = new Client({ name: 'built-harness-test', version: '1.0.0' })
  await client.connect(transport)
  const tools = await client.listTools()
  assert.equal(tools.tools.length, 8)
  const mcpSaved = textResult(await client.callTool({ name: 'memory_save', arguments: { content: 'Built MCP gamma is yellow', kind: 'fact' } }))
  assert.ok(mcpSaved.id)
  const mcpFound = textResult(await client.callTool({ name: 'memory_search', arguments: { query: 'atlas' } }))
  assert.equal(mcpFound[0].id, saved.id)
  const mcpKnowledge = textResult(await client.callTool({ name: 'knowledge_search', arguments: { query: 'atlas', searchMode: 'keyword' } }))
  assert.ok(mcpKnowledge.chunks.length >= 1)
  const mcpPrepared = textResult(await client.callTool({ name: 'context_prepare', arguments: { query: 'atlas' } }))
  assert.ok(mcpPrepared.hits >= 1)
  const mcpRuntime = textResult(await client.callTool({ name: 'runtime_state', arguments: {} }))
  assert.equal(mcpRuntime.state, 'Running')
  const mcpHealth = textResult(await client.callTool({ name: 'health', arguments: {} }))
  assert.equal(mcpHealth.integrity.healthy, true)
  assert.equal(client.getServerCapabilities()?.resources?.listChanged, false)
  const templates = await client.listResourceTemplates()
  assert.equal(templates.resourceTemplates.length, 2)
  const resources = await client.listResources()
  const mcpMemoryUri = 'agentos://memory/local/' + encodeURIComponent(saved.id)
  assert.ok(resources.resources.some(item => item.uri === mcpMemoryUri))
  const memoryResource = await client.readResource({ uri: mcpMemoryUri })
  assert.equal(memoryResource.contents[0].text, 'Built CLI atlas is green')
  const documentResource = resources.resources.find(item => item.uri.startsWith('agentos://knowledge/local/'))
  assert.ok(documentResource)
  const knowledgeResource = await client.readResource({ uri: documentResource.uri })
  assert.match(knowledgeResource.contents[0].text, /Built harness knowledge atlas is green/u)
  const readOnlyTransport = new StdioClientTransport({ command: process.platform === 'win32' ? process.execPath : path.join(root, 'lib/mcp.js'), args: process.platform === 'win32' ? [path.join(root, 'lib/mcp.js')] : [], cwd: root, env: { ...env, AGENTOS_MCP_READ_ONLY: '1', AGENTOS_MCP_CLIENT_ID: 'built-read-only' } })
  readOnlyClient = new Client({ name: 'untrusted-read-only-name', version: '1.0.0' })
  await readOnlyClient.connect(readOnlyTransport)
  const readOnlyTools = await readOnlyClient.listTools()
  assert.equal(readOnlyTools.tools.length, 5)
  assert.equal(readOnlyTools.tools.some(tool => tool.name === 'memory_save'), false)
  await assert.rejects(readOnlyClient.callTool({ name: 'memory_save', arguments: { content: 'Read-only stdio write must fail' } }), error => error?.code === -32602 && error?.data?.code === 'TOOL_NOT_FOUND')
  const readOnlyResources = await readOnlyClient.listResources()
  assert.ok(readOnlyResources.resources.length >= 1)
  rawChild = spawn(process.platform === 'win32' ? process.execPath : path.join(root, 'lib/mcp.js'), process.platform === 'win32' ? [path.join(root, 'lib/mcp.js')] : [], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] })
  let rawOutput = ''
  rawChild.stdout.on('data', chunk => { rawOutput += chunk.toString('utf8') })
  rawChild.stdin.write('{malformed json}\n')
  rawChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 123 }) + '\n')
  rawChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 'raw-ping', method: 'ping' }) + '\n')
  await waitForOutput(() => rawOutput.trim().split(/\r?\n/u).length >= 3, 'raw stdio parse recovery')
  const rawResponses = rawOutput.trim().split(/\r?\n/u).map(line => JSON.parse(line))
  assert.equal(rawResponses[0].error.code, -32700)
  assert.equal(rawResponses[0].id, null)
  assert.equal(rawResponses[1].error.code, -32600)
  assert.ok(rawResponses[2].result)
  assert.equal(rawOutput.includes('malformed json'), false)
  rawChild.kill('SIGTERM')
  await once(rawChild, 'close')
  console.log(JSON.stringify({ ok: true, directExecutable: process.platform !== 'win32', cli: { memorySaved: true, memoryFound: true, contextPrepared: true, runtime: runtime.state, healthy: true, capabilities: true, resources: cliResources.resources.length }, mcp: { transport: 'stdio', tools: tools.tools.length, memorySaved: true, memoryFound: true, knowledgeFound: true, contextPrepared: true, runtime: mcpRuntime.state, healthy: true, capabilities: client.getServerCapabilities(), resources: resources.resources.length, readOnlyTools: readOnlyTools.tools.length, readOnlyWriteDenied: true, malformedStdioRejected: true, stdioRecovered: true } }))
} finally {
  if (rawChild && rawChild.exitCode === null && rawChild.signalCode === null) rawChild.kill('SIGTERM')
  if (readOnlyClient) await readOnlyClient.close()
  if (client) await client.close()
  await rm(dir, { recursive: true, force: true })
}
