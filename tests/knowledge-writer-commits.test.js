import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LibKnowledgeStore } from '../src/knowledge-store.js'

test('knowledge writer upload, lexical reindex and scoped delete are executable', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-knowledge-writer-'))
  const store = new LibKnowledgeStore({ dbPath: path.join(dir, 'knowledge.db'), forceBuiltin: true, provider: null })
  try {
    const uploaded = await store.uploadDocument({ scopeId: 'local', userId: 'owner', filename: 'writer.md', mimeType: 'text/markdown', content: 'writer commit evidence', metadata: {} })
    assert.equal(uploaded.chunks > 0, true)
    const reindexed = await store.reindexDocument({ id: uploaded.documentId, scopeId: 'local', userId: 'owner' })
    assert.equal(reindexed.reindexed, true)
    assert.equal((await store.deleteDocument({ id: uploaded.documentId, scopeId: 'other', userId: 'owner' })).deleted, false)
    assert.equal((await store.deleteDocument({ id: uploaded.documentId, scopeId: 'local', userId: 'owner' })).deleted, true)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
