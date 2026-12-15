import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SourceRegistry, SourceStateStore, FileFetcher, EvidenceStore, PersistentScheduler, openSourceDatabase } from '../src/context/sources/index.ts'
import { createRouteGrantAuthority } from '../src/context/authorization.ts'
import { LibKnowledgeStore } from '../src/knowledge-store.js'
import { KnowledgeProjection } from '../src/context/knowledge-projection.ts'
import { createEmbeddingProvider } from '../src/embedding-providers.ts'

test('remote embedding is only used after exact one-time cloud grant; every other path fails closed', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-cloud-projection-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const db = openSourceDatabase(path.join(home, 'context.db'))
  const authority = createRouteGrantAuthority({ database: db, now: () => 1000 })
  const registry = new SourceRegistry({ database: db, homeDirectory: home, cloudAuthority: authority })
  const evidence = new EvidenceStore({ database: db, registry }), state = new SourceStateStore({ database: db })
  const scheduler = new PersistentScheduler({ registry, evidenceStore: evidence, database: db, fetcher: new FileFetcher({ registry, stateStore: state }), stateStore: state })
  registry.scheduler = scheduler
  let calls = 0
  const provider = { isLocal: false, getDimensions: () => 1, getModelName: () => 'text-embedding-test', describe: async () => ({ mode: 'openai', model: 'text-embedding-test', baseUrl: destination.canonical_uri }), embedDocuments: async rows => { calls++; return rows.map(() => [0.1]) }, dispose: async () => {} }
  const knowledge = new LibKnowledgeStore({ dbPath: path.join(home, 'knowledge.db'), provider })
  const projection = new KnowledgeProjection({ evidenceStore: evidence, knowledgeStore: knowledge })
  const source = registry.register({ type: 'file', root, scope: 'local' })
  const destination = { kind: 'internet', canonical_uri: 'https://embedding.example/v1/embeddings', account: 'acct', project: 'project', region: 'test' }
  try {
    writeFileSync(path.join(root, 'local.md'), 'local-only document')
    await scheduler.runJob(scheduler.schedule(source.id, { runAt: 0, intervalMs: null }).id)
    const localRevision = await evidence.readRevision(evidence.query({ sourceId: source.id })[0].id)
    await projection.upload(localRevision)
    assert.equal(calls, 0)
    writeFileSync(path.join(root, 'cloud.md'), 'authorized cloud document')
    await scheduler.runJob(scheduler.schedule(source.id, { runAt: 0, intervalMs: null }).id)
    const cloudRevision = await evidence.readRevision(evidence.query({ sourceId: source.id }).find(row => row.uri.endsWith('/cloud.md')).id)
    assert.ok(cloudRevision)
    await registry.grantCloudProcessing({ sourceId: source.id, scopeId: 'local', content: 'authorized cloud document', destination, model: 'text-embedding-test', notAfter: 2000 })
    const uploaded = await projection.upload(cloudRevision)
    assert.ok(uploaded.documentId)
    assert.equal(calls, 1)
    const document = (await knowledge.listDocuments({ scopeId: 'local', userId: 'local', limit: 10 })).documents.find(row => row.filename === 'cloud.md')
    assert.equal(document.metadata.cloudGrantId !== undefined, true)
    await projection.upload(cloudRevision)
    assert.equal(calls, 1)
    const reindexed = await knowledge.reindexDocument({ scopeId: 'local', userId: 'local', id: uploaded.documentId })
    assert.equal(reindexed.semanticIndexed, true)
    assert.equal(reindexed.semanticErrorCode, 'ROUTE_GRANT_REQUIRED')
    await knowledge.ensureScopeVectors(provider, 1, 'local', 'local')
    assert.equal(calls, 1)
    const direct = await knowledge.uploadDocument({ scopeId: 'local', userId: 'local', filename: 'direct.md', mimeType: 'text/plain', content: 'unauthorized direct upload', processingPolicy: 'remote-authorized', metadata: { processingPolicy: 'remote-authorized' } })
    assert.equal(direct.semanticPending, true)
    assert.equal(direct.semanticErrorCode, 'ROUTE_GRANT_REQUIRED')
    assert.equal(calls, 1)
    writeFileSync(path.join(root, 'unauthorized.md'), 'new content without matching grant')
    await scheduler.runJob(scheduler.schedule(source.id, { runAt: 0, intervalMs: null }).id)
    const unauthorized = await evidence.readRevision(evidence.query({ sourceId: source.id }).find(row => row.uri.endsWith('/unauthorized.md')).id)
    await assert.rejects(projection.upload(unauthorized), { code: 'ROUTE_PAYLOAD_MISMATCH' })
    assert.equal(calls, 1)
  } finally { await projection.close(); await scheduler.close(); await knowledge.close(); db.close(); rmSync(home, { recursive: true, force: true }) }
})


test('provider.pin freezes model and base URL across volatile configuration changes', async () => {
  const requests = []
  const config = { embeddingProvider: 'openai', embeddingBaseUrl: 'https://a.example/v1', embeddingModel: 'model-a', allowRemoteModels: true }
  const provider = createEmbeddingProvider({ credentials: { resolve: async () => ({ value: 'test-key' }) } }, config, {
    fetcher: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return new Response(JSON.stringify({ data: [{ embedding: [0.1], index: 0 }] }), { status: 200, headers: { 'content-type': 'application/json' } }) },
  })
  try {
    const pinned = provider.pin()
    config.embeddingBaseUrl = 'https://b.example/v1'
    config.embeddingModel = 'model-b'
    assert.equal(pinned.getModelName(), 'model-a')
    assert.equal((await pinned.describe()).baseUrl, 'https://a.example/v1')
    await pinned.embedDocuments(['pinned content'])
    assert.equal(requests[0].url, 'https://a.example/v1/embeddings')
    assert.equal(requests[0].body.model, 'model-a')
  } finally { await provider.dispose() }
})


test('vector backfill keeps one pinned local provider across more than 64 chunks', async () => {
  const knowledge = new LibKnowledgeStore({ dbPath: ':memory:', provider: null })
  try {
    for (let i = 0; i < 130; i++) await knowledge.uploadDocument({ scopeId: 'local', userId: 'local', filename: 'local-' + i + '.txt', mimeType: 'text/plain', content: 'local content ' + i, processingPolicy: 'local-only', metadata: { processingPolicy: 'local-only' } })
    const config = { mode: 'local' }, calls = []
    const dynamic = {
      get isLocal() { return config.mode === 'local' },
      pin() {
        const mode = config.mode
        return { isLocal: mode === 'local', getDimensions: () => 1, getModelName: () => mode, embedDocuments: async rows => { calls.push(mode); config.mode = 'remote'; return rows.map(() => [0.1]) } }
      },
      embedDocuments: async rows => { calls.push(config.mode); config.mode = 'remote'; return rows.map(() => [0.1]) },
    }
    await knowledge.ensureScopeVectors(dynamic, 1, 'local', 'local')
    assert.equal(calls.length, 3)
    assert.deepEqual([...new Set(calls)], ['local'])
  } finally { await knowledge.close() }
})
