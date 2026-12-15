import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SourceRegistry, SourceStateStore, FileFetcher, EvidenceStore, PersistentScheduler, openSourceDatabase } from '../src/context/sources/index.ts'
import { LibKnowledgeStore } from '../src/knowledge-store.js'
import { KnowledgeProjection } from '../src/context/knowledge-projection.ts'

test('revocation hides evidence and projected knowledge immediately while audit and runtime purge remain available', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-revocation-read-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const database = openSourceDatabase(path.join(home, 'context.db')), registry = new SourceRegistry({ database, homeDirectory: home }), evidence = new EvidenceStore({ database, registry }), state = new SourceStateStore({ database })
  const knowledge = new LibKnowledgeStore({ dbPath: path.join(home, 'knowledge.db'), provider: null })
  const projection = new KnowledgeProjection({ evidenceStore: evidence, knowledgeStore: knowledge, tickMs: 10 })
  registry.knowledgeProjection = projection
  const scheduler = new PersistentScheduler({ registry, evidenceStore: evidence, database, fetcher: new FileFetcher({ registry, stateStore: state }), stateStore: state })
  registry.scheduler = scheduler
  const source = registry.register({ type: 'file', root, scope: 'local' })
  try {
    writeFileSync(path.join(root, 'proof.md'), 'revocation proof content')
    await scheduler.runJob(scheduler.schedule(source.id, { runAt: 0, intervalMs: null }).id)
    await projection.runOnce()
    const before = await knowledge.searchKnowledge({ scopeId: 'local', userId: 'local', query: 'revocation proof', searchMode: 'keyword', limit: 5 })
    assert.equal(before.chunks.length, 1)
    const documentId = (await knowledge.listDocuments({ scopeId: 'local', userId: 'local', limit: 10 })).documents[0].id
    const handler = (await import('../src/context/rpc-service.js')).createContextRpcHandler({ service: {
      listDocuments: async input => (await knowledge.listDocuments({ ...input, limit: input.limit ?? 10 })).documents,
      listDocumentChunks: input => knowledge.listDocumentChunks(input),
      searchDocuments: async input => (await knowledge.searchKnowledge(input)).chunks,
    }, config: { scopeId: 'local' } })
    const revision = evidence.query({ sourceId: source.id })[0]
    const originalPlan = evidence.planSourcePurge
    evidence.planSourcePurge = () => { throw Object.assign(new Error('PURGE_INJECTED'), { code: 'PURGE_INJECTED' }) }
    const revoked = registry.revokeDirectory(source.id, 'local')
    assert.equal(revoked.source.status, 'revoked')
    assert.equal(revoked.purgeError.code, 'PURGE_INJECTED')
    assert.deepEqual(evidence.query({ sourceId: source.id }), [])
    assert.equal(evidence.getRevision(revision.id), null)
    assert.equal((await knowledge.searchKnowledge({ scopeId: 'local', userId: 'local', query: 'revocation proof', searchMode: 'keyword', limit: 5 })).chunks.length, 0)
    assert.equal(evidence.query({ sourceId: source.id, includeRevoked: true }).length, 1)
    assert.ok(evidence.getRevision(revision.id, { includeRevoked: true }))
    evidence.planSourcePurge = originalPlan
    assert.equal((await handler('documents', { scopeId: 'local' })).items.length, 0)
    assert.equal((await handler('document/chunks', { scopeId: 'local', id: documentId })).document, null)
    assert.equal((await handler('documents/search', { scopeId: 'local', query: 'revocation proof', searchMode: 'keyword' })).items.length, 0)
    projection.db.run('DELETE FROM knowledge_projection_map WHERE revision_id=?', revision.id)
    const plan = evidence.planSourcePurge({ sourceId: source.id, scope: 'local', reason: 'revocation' })
    const originalRemove = projection.remove
    projection.remove = async () => ({ deleted: false })
    const pending = await projection.completePurgePlan(plan.id)
    assert.equal(pending.status, 'pending')
    projection.remove = originalRemove
    const completed = await projection.completePurgePlan(plan.id)
    assert.equal(completed.status, 'completed')
    assert.ok(completed.receipt.deleted >= 1)
    const removed = await knowledge.listDocumentChunks({ scopeId: 'local', userId: 'local', id: documentId, includeRevoked: true })
    assert.equal(removed.document, null)
    assert.equal(removed.chunks.length, 0)
    assert.equal(evidence.listPendingPurgePlans().length, 0)
    assert.equal(evidence.getSourcePurgePlan(source.id).status, 'completed')
    assert.equal((await knowledge.searchKnowledge({ scopeId: 'local', userId: 'local', query: 'revocation proof', searchMode: 'keyword', limit: 5 })).chunks.length, 0)
    assert.equal(evidence.query({ sourceId: source.id, includeRevoked: true, includeTombstoned: true }).length, 1)
  } finally { await projection.close(); await scheduler.close(); await knowledge.close(); database.close(); rmSync(home, { recursive: true, force: true }) }
})
