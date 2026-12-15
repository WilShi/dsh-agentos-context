import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EvidenceStore } from '../src/context/evidence-store.ts'
import { KnowledgeProjection } from '../src/context/knowledge-projection.ts'
import { SourceRegistry, openSourceDatabase } from '../src/context/sources/index.ts'
import { LibKnowledgeStore } from '../src/knowledge-store.js'
import { createEmbeddingProvider } from '../src/embedding-providers.ts'

const scopeId = 'local:source-policy'

function fixture(t, { provider, type = 'file', afterUpload } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-source-embedding-policy-'))
  const contextDb = openSourceDatabase(':memory:')
  const registry = new SourceRegistry({ database: contextDb, now: () => 1000 })
  const source = registry.register(type === 'file'
    ? { type, root: dir, scope: scopeId }
    : { type, url: 'https://example.com/notes', scope: scopeId })
  const evidence = new EvidenceStore({ database: contextDb, registry, now: () => 1000 })
  const knowledge = new LibKnowledgeStore({ dbPath: path.join(dir, 'dsh-knowledge.db'), forceBuiltin: true, provider })
  const uploads = []
  const uploadDocument = knowledge.uploadDocument.bind(knowledge)
  knowledge.uploadDocument = async input => {
    const result = await uploadDocument(input)
    uploads.push({ input, result })
    return result
  }
  const projection = new KnowledgeProjection({ evidenceStore: evidence, knowledgeStore: knowledge, afterUpload })
  t.after(async () => {
    await knowledge.close()
    contextDb.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { contextDb, registry, source, evidence, knowledge, projection, uploads }
}

function putRevision(f, content = 'synthetic local policy needle') {
  const revision = f.evidence.putRevision({
    sourceId: f.source.id,
    scope: scopeId,
    uri: f.source.type === 'file' ? 'file:///note.md' : 'https://example.com/note.md',
    raw: Buffer.from(content),
    parsedText: content,
    mimeType: 'text/plain',
    metadata: {},
  })
  return f.evidence.readRevision(revision.id)
}

function embeddingSpy(local = false) {
  const provider = {
    isLocal: local,
    calls: [],
    documentCalls: 0,
    queryCalls: 0,
    texts: [],
    getModelName: () => {
      provider.calls.push('getModelName')
      return local ? 'synthetic-local-engine' : 'remote:synthetic-spy'
    },
    getDimensions: () => {
      provider.calls.push('getDimensions')
      return 3
    },
    embedDocuments: async texts => {
      provider.calls.push('embedDocuments')
      provider.documentCalls++
      provider.texts.push(...texts)
      return texts.map(() => [1, 0, 0])
    },
    embedQuery: async () => {
      provider.calls.push('embedQuery')
      provider.queryCalls++
      return [1, 0, 0]
    },
  }
  return provider
}

function useProvider(f, provider) {
  f.knowledge.provider = provider
  f.knowledge.providerPromise = null
  f.knowledge.queryEmbeddingCache.clear()
}

function listDocuments(f) {
  return f.knowledge.listDocuments({ scopeId, userId: scopeId, limit: 10 })
}

function removePersistedPolicy(f, documentId) {
  const row = f.knowledge.db.prepare('SELECT metadata FROM documents WHERE id=?').get(documentId)
  const metadata = JSON.parse(row.metadata)
  delete metadata.processingPolicy
  f.knowledge.db.prepare('UPDATE documents SET metadata=? WHERE id=?').run(JSON.stringify(metadata), documentId)
}

test('local-only upload persists policy, never calls remote provider, and retry stays idempotent', async t => {
  const provider = embeddingSpy()
  let crash = true
  const f = fixture(t, {
    provider,
    afterUpload: async () => {
      if (!crash) return
      crash = false
      throw Object.assign(new Error('synthetic post-upload crash'), { code: 'SIMULATED_CRASH' })
    },
  })
  const revision = putRevision(f)

  await assert.rejects(f.projection.upload(revision), { code: 'SIMULATED_CRASH' })
  const retry = await f.projection.upload(revision)
  assert.equal(retry.duplicate, false)
  assert.equal(f.uploads.length, 2)
  assert.equal(new Set(f.uploads.map(upload => upload.result.documentId)).size, 1)
  for (const upload of f.uploads) {
    assert.equal(upload.input.processingPolicy, 'local-only')
    assert.equal(upload.result.semanticIndexed, false)
    assert.equal(upload.result.semanticPending, true)
    assert.equal(upload.result.semanticErrorCode, 'REMOTE_PROCESSING_FORBIDDEN')
  }
  assert.deepEqual(provider.calls, [])

  const documents = await listDocuments(f)
  assert.equal(documents.documents.length, 1)
  assert.equal(documents.documents[0].metadata.processingPolicy, 'local-only')
  assert.equal(documents.documents[0].semanticPending, true)
  const lexical = await f.knowledge.searchKnowledge({ scopeId, userId: scopeId, query: 'policy needle', searchMode: 'keyword', threshold: -1 })
  assert.equal(lexical.chunks[0]?.documentId, retry.documentId)

  assert.equal((await f.projection.upload(revision)).duplicate, true)
  assert.equal(f.uploads.length, 2)
  assert.equal((await listDocuments(f)).documents.length, 1)
  assert.deepEqual(provider.calls, [])
})

test('only the synchronous isLocal capability permits local-only embedding', async t => {
  const provider = embeddingSpy(true)
  provider.describe = async () => { throw new Error('describe must not be needed') }
  const f = fixture(t, { provider })
  await f.projection.upload(putRevision(f))

  assert.equal(f.uploads[0].result.semanticIndexed, true)
  assert.equal(f.uploads[0].result.semanticPending, false)
  assert.equal(provider.documentCalls, 1)
  assert.equal((await listDocuments(f)).documents[0].semanticIndexed, true)
})

const rejectedCapabilities = [
  ['legacy local property', { local: true }],
  ['sync describe mode', { describe: () => ({ mode: 'local' }) }],
  ['async describe mode', { describe: async () => ({ mode: 'local' }) }],
  ['local model prefix', { getModelName: () => 'local:synthetic-embedder' }],
]
for (const [name, capability] of rejectedCapabilities) {
  test('local-only upload rejects indirect locality inference: ' + name, async t => {
    const provider = { ...embeddingSpy(), ...capability }
    const f = fixture(t, { provider })
    await f.projection.upload(putRevision(f))

    assert.equal(f.uploads[0].result.semanticIndexed, false)
    assert.equal(f.uploads[0].result.semanticPending, true)
    assert.equal(f.uploads[0].result.semanticErrorCode, 'REMOTE_PROCESSING_FORBIDDEN')
    assert.equal(provider.documentCalls, 0)
  })
}

test('legacy source document without persisted metadata policy also fails closed', async t => {
  const provider = embeddingSpy()
  const f = fixture(t, { provider })
  f.contextDb.run('UPDATE source_registry_sources SET config_json=? WHERE id=?', '{}', f.source.id)
  await f.projection.upload(putRevision(f))
  const documentId = f.uploads[0].result.documentId
  removePersistedPolicy(f, documentId)

  const result = await f.knowledge.reindexDocument({ id: documentId, scopeId, userId: scopeId })
  assert.equal(result.semanticPending, true)
  assert.equal(result.semanticErrorCode, 'REMOTE_PROCESSING_FORBIDDEN')
  assert.deepEqual(provider.calls, [])
  assert.equal((await listDocuments(f)).documents[0].semanticIndexed, false)
})

test('new non-file source keeps existing behavior with an explicit persisted default', async t => {
  const provider = embeddingSpy()
  const f = fixture(t, { provider, type: 'web' })
  await f.projection.upload(putRevision(f))

  assert.equal('processingPolicy' in f.uploads[0].input, false)
  assert.equal(f.uploads[0].result.semanticIndexed, true)
  assert.equal(provider.documentCalls, 1)
  assert.equal((await listDocuments(f)).documents[0].metadata.processingPolicy, 'remote-allowed')
})

test('hybrid search blocks remote query and document calls, then permits a local provider', async t => {
  const remote = embeddingSpy()
  const f = fixture(t, { provider: remote })
  await f.projection.upload(putRevision(f))

  const remoteResult = await f.knowledge.searchKnowledge({ scopeId, userId: scopeId, query: 'policy needle', searchMode: 'hybrid', threshold: -1 })
  assert.deepEqual(remoteResult.chunks[0]?.metadata.searchModes, ['keyword'])
  assert.equal(remoteResult.semanticPending, true)
  assert.deepEqual(remote.calls, [])
  assert.equal((await listDocuments(f)).documents[0].semanticIndexed, false)

  const local = embeddingSpy(true)
  useProvider(f, local)
  const localResult = await f.knowledge.searchKnowledge({ scopeId, userId: scopeId, query: 'policy needle', searchMode: 'hybrid', threshold: -1 })
  assert.ok(localResult.chunks[0]?.metadata.searchModes.includes('semantic'))
  assert.equal(local.queryCalls, 1)
  assert.equal(local.documentCalls, 1)
  assert.equal((await listDocuments(f)).documents[0].semanticIndexed, true)
})

test('scope vector maintenance blocks remote reads and flags, then permits local indexing', async t => {
  const remote = embeddingSpy()
  const f = fixture(t, { provider: remote })
  const uploaded = f.uploads
  await f.projection.upload(putRevision(f))
  const documentId = uploaded[0].result.documentId

  const remotePrepared = await f.knowledge.ensureScopeVectors(remote, 3, scopeId, scopeId)
  assert.equal(remotePrepared.noop, true)
  assert.deepEqual(remotePrepared.documentIds, [])
  assert.deepEqual(f.knowledge.commitScopeVectors(remotePrepared), { indexed: 0 })
  assert.deepEqual(remote.calls, [])
  assert.equal((await listDocuments(f)).documents[0].semanticIndexed, false)

  const local = embeddingSpy(true)
  useProvider(f, local)
  const localPrepared = await f.knowledge.ensureScopeVectors(local, 3, scopeId, scopeId)
  assert.equal(localPrepared.noop, false)
  assert.deepEqual(localPrepared.documentIds, [documentId])
  assert.equal(localPrepared.missing.length, 1)
  assert.deepEqual(f.knowledge.commitScopeVectors(localPrepared), { indexed: 1 })
  assert.equal(local.documentCalls, 1)
  assert.equal((await listDocuments(f)).documents[0].semanticIndexed, true)
})

test('reindex blocks remote chunk reads and flags, then permits local indexing', async t => {
  const remote = embeddingSpy()
  const f = fixture(t, { provider: remote })
  await f.projection.upload(putRevision(f))
  const documentId = f.uploads[0].result.documentId

  const remoteResult = await f.knowledge.reindexDocument({ id: documentId, scopeId, userId: scopeId })
  assert.equal(remoteResult.semanticPending, true)
  assert.equal(remoteResult.semanticErrorCode, 'REMOTE_PROCESSING_FORBIDDEN')
  assert.deepEqual(remote.calls, [])
  assert.equal((await listDocuments(f)).documents[0].semanticIndexed, false)

  const local = embeddingSpy(true)
  useProvider(f, local)
  const localResult = await f.knowledge.reindexDocument({ id: documentId, scopeId, userId: scopeId })
  assert.equal(localResult.semanticIndexed, true)
  assert.equal(localResult.semanticPending, false)
  assert.equal(local.documentCalls, 1)
  assert.equal((await listDocuments(f)).documents[0].semanticIndexed, true)
})

test('mixed-scope vector maintenance never sends or marks a restricted document', async t => {
  const f = fixture(t, { provider: null })
  await f.projection.upload(putRevision(f, 'restricted synthetic source text'))
  const restrictedId = f.uploads[0].result.documentId
  const manual = await f.knowledge.uploadDocument({ scopeId, userId: scopeId, filename: 'manual.md', mimeType: 'text/plain', content: 'public synthetic manual text', metadata: {} })
  assert.equal(manual.semanticPending, true)

  const remote = embeddingSpy()
  useProvider(f, remote)
  const prepared = await f.knowledge.ensureScopeVectors(remote, 3, scopeId, scopeId)
  assert.deepEqual(prepared.documentIds, [manual.documentId])
  assert.deepEqual(remote.texts, ['public synthetic manual text'])
  assert.equal(remote.texts.includes('restricted synthetic source text'), false)
  f.knowledge.commitScopeVectors(prepared)

  const documents = (await listDocuments(f)).documents
  assert.equal(documents.find(document => document.id === restrictedId).semanticIndexed, false)
  assert.equal(documents.find(document => document.id === restrictedId).semanticPending, true)
  assert.equal(documents.find(document => document.id === manual.documentId).semanticIndexed, true)
})

test('embedding provider factory exposes synchronous local capability without inference', () => {
  const config = {
    embeddingProvider: 'local',
    embeddingBaseUrl: '',
    embeddingModel: 'synthetic-remote',
    localEmbeddingModel: 'synthetic-local',
    embeddingBatchSize: 10,
    embeddingTimeoutMs: 1000,
    apiKeyEnv: 'SYNTHETIC_UNUSED_KEY',
  }
  const provider = createEmbeddingProvider({}, config, { transformersLoader: async () => { throw new Error('not loaded') } })
  assert.equal(provider.isLocal, true)
  config.embeddingProvider = 'openai'
  config.embeddingBaseUrl = 'https://models.example.com'
  assert.equal(provider.isLocal, false)
  config.embeddingProvider = 'off'
  assert.equal(provider.isLocal, false)
})
