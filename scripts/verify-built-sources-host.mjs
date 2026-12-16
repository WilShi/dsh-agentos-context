import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'
if (!process.env.AGENTOS_RECOVERY_SECRET) process.env.AGENTOS_RECOVERY_SECRET = Buffer.alloc(32, 19).toString('base64url')

const temp = await mkdtemp(path.join(os.tmpdir(), 'agentos-context-sources-host-'))
const sourceDir = path.join(temp, 'authorized-source')
await import('node:fs/promises').then(fs => fs.mkdir(sourceDir, { recursive: true }))
await writeFile(path.join(sourceDir, 'note.md'), '# Synthetic authorized source\n\nsynthetic source needle for host projection\n')
const previousHome = process.env.OPENCONTEXT_HOME
process.env.OPENCONTEXT_HOME = temp
const tools = [], effects = [], handlers = new Map(), routes = []
const ctx = {
  logger: { info() {}, warn() {} },
  credentials: { resolve: async () => undefined, describe: async () => ({ configured: false }) },
  tools: { register(tool) { tools.push(tool); return () => {} } },
  agents: {}, agentDefaultModel: {}, systemPrompt: {}, llm: {},
  sessions: { get() { return undefined } },
  commands: { register() { return () => {} } },
  skills: { register() { return () => {} } },
  connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
  settings: { configure() { return () => {} } },
  plugin() { return () => {} },
  inject(_deps, fn) { fn(ctx); return () => {} },
  on(event, fn) { const rows = handlers.get(event) ?? []; rows.push(fn); handlers.set(event, rows); return () => {} },
  effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
  get(key) { if (key === 'commands') return this.commands; if (key === 'skill') return { register() { return () => {} } }; return this[key] },
}
try {
  await apply(ctx, {
    contextDbPath: path.join(temp, 'context.db'),
    scopeId: 'local:source',
    sources: [{ type: 'file', root: sourceDir, scope: 'local:source', mode: 'manual' }],
    sourceAutoStart: true,
    capturePrompts: false,
    captureToolResults: false,
    enableInsights: false,
    enableKnowledge: true,
    autoSummarize: false,
    embeddingProvider: 'off',
    allowRemoteModels: false,
    allowModelDownloads: false,
  })
  const search = tools.find(tool => tool.name === 'knowledge_search')
  assert.ok(search, 'knowledge_search must be registered')
  let result
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    result = await search.execute({ query: 'synthetic source needle', limit: 5, threshold: 0 }, { signal: new AbortController().signal, agent: { session: { id: 's', header: { cwd: sourceDir } } } })
    if (result?.data?.chunks?.length > 0) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(result?.ok, JSON.stringify(result))
  assert.ok(result.data.chunks.length > 0, 'authorized source text must become searchable through the real host')
  const metadata = result.data.chunks[0].metadata?.document ?? result.data.chunks[0].metadata ?? {}
  assert.ok(metadata.sourceRevisionId, 'knowledge chunks must retain source revision lineage')
  assert.match(metadata.sourceUri ?? '', /note\.md$/u)
  console.log(JSON.stringify({ ok: true, tools: tools.length, routes: routes.length, chunks: result.data.chunks.length, sourceRevisionId: metadata.sourceRevisionId, sourceUri: metadata.sourceUri }))
} finally {
  for (const dispose of effects.reverse()) if (typeof dispose === 'function') await dispose()
  if (previousHome === undefined) delete process.env.OPENCONTEXT_HOME
  else process.env.OPENCONTEXT_HOME = previousHome
  await rm(temp, { recursive: true, force: true })
}
