import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { LibKnowledgeStore } from '../src/knowledge-store.js'

test('vector cleanup survives reupload, reindex and deletion with exact chunk ids', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentos-vector-cleanup-'))
  const provider = { getDimensions: () => 384, getModelName: () => 'synthetic', embedDocuments: async rows => rows.map(() => Array(384).fill(0.1)), embedQuery: async () => Array(384).fill(0.1) }
  const store = new LibKnowledgeStore({ dbPath: path.join(dir, 'knowledge.db'), provider })
  const scopeId = 'local:vector-cleanup', userId = scopeId
  try {
    const input = { scopeId, userId, filename: 'cleanup.md', mimeType: 'text/markdown', content: 'vector cleanup marker', metadata: {} }
    const first = await store.uploadDocument(input)
    assert.equal(first.chunks, 1)
    const second = await store.uploadDocument(input)
    assert.equal(second.chunks, 1)
    const found = await store.searchKnowledge({ scopeId, userId, query: 'vector cleanup marker', searchMode: 'keyword' })
    assert.equal(found.chunks.length, 1)
    const reindexed = await store.reindexDocument({ id: first.documentId, scopeId, userId })
    assert.equal(reindexed.reindexed, true)
    const deleted = await store.deleteDocument({ id: first.documentId, scopeId, userId })
    assert.equal(deleted.deleted, true)
    const after = await store.searchKnowledge({ scopeId, userId, query: 'vector cleanup marker', searchMode: 'keyword' })
    assert.equal(after.chunks.length, 0)
  } finally {
    await store.close()
    await rm(dir, { recursive: true, force: true })
  }
})
