import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EvidenceStore } from '../src/context/evidence-store.ts'
import { KnowledgeProjection } from '../src/context/knowledge-projection.ts'
import { SourceRegistry, openSourceDatabase } from '../src/context/sources/index.ts'
import { LibKnowledgeStore } from '../src/knowledge-store.js'

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-knowledge-projection-'))
  const contextDb = openSourceDatabase(':memory:')
  const registry = new SourceRegistry({ database: contextDb, now: () => 1000 })
  const source = registry.register({ type: 'file', root: dir, scope: 'local:projection' })
  const evidence = new EvidenceStore({ database: contextDb, registry, now: () => 1000 })
  const knowledge = new LibKnowledgeStore({ dbPath: path.join(dir, 'dsh-knowledge.db'), forceBuiltin: true, provider: null })
  return { dir, contextDb, registry, source, evidence, knowledge }
}

test('projection uploads immutable revisions to searchable knowledge without duplicates', async t => {
  const f = fixture(t)
  t.after(async () => { await f.knowledge.close(); f.contextDb.close(); rmSync(f.dir, { recursive: true, force: true }) })
  const revision = f.evidence.putRevision({ sourceId: f.source.id, scope: 'local:projection', uri: 'file:///note.md', raw: Buffer.from('synthetic first'), parsedText: 'synthetic first', mimeType: 'text/plain', metadata: {} })
  const projection = new KnowledgeProjection({ evidenceStore: f.evidence, knowledgeStore: f.knowledge })
  const first = await projection.runOnce()
  assert.equal(first.uploaded, 1)
  const listed = await f.knowledge.listDocuments({ scopeId: 'local:projection', userId: 'local:projection', limit: 10 })
  assert.equal(listed.documents.length, 1)
  assert.equal((await f.knowledge.searchKnowledge({ scopeId: 'local:projection', userId: 'local:projection', query: 'synthetic', searchMode: 'keyword' })).chunks.length > 0, true)
  assert.deepEqual(await projection.runOnce(), { processed: 0, uploaded: 0, deleted: 0, duplicates: 0, skipped: 0 })
  assert.equal((await f.knowledge.listDocuments({ scopeId: 'local:projection', userId: 'local:projection', limit: 10 })).documents.length, 1)
})

test('projection keeps a revision chain and deletes mapped documents on tombstone', async t => {
  const f = fixture(t)
  t.after(async () => { await f.knowledge.close(); f.contextDb.close(); rmSync(f.dir, { recursive: true, force: true }) })
  const first = f.evidence.putRevision({ sourceId: f.source.id, scope: 'local:projection', uri: 'file:///note.md', raw: Buffer.from('first'), parsedText: 'first', mimeType: 'text/plain', metadata: {} })
  const second = f.evidence.putRevision({ sourceId: f.source.id, scope: 'local:projection', uri: 'file:///note.md', raw: Buffer.from('second'), parsedText: 'second', mimeType: 'text/plain', metadata: {} })
  assert.equal(second.revision, 2)
  const projection = new KnowledgeProjection({ evidenceStore: f.evidence, knowledgeStore: f.knowledge })
  await projection.runOnce()
  let listed = await f.knowledge.listDocuments({ scopeId: 'local:projection', userId: 'local:projection', limit: 10 })
  assert.equal(listed.documents.length, 2)
  assert.equal(listed.documents.some(row => row.metadata.previousDocumentId), true)
  f.evidence.tombstone({ sourceId: f.source.id, scope: 'local:projection', uri: 'file:///note.md', reason: 'removed' })
  await projection.runOnce()
  listed = await f.knowledge.listDocuments({ scopeId: 'local:projection', userId: 'local:projection', limit: 10 })
  assert.equal(listed.documents.length, 0)
})

test('projection replay after a crash between upload and mapping is idempotent', async t => {
  const f = fixture(t)
  t.after(async () => { await f.knowledge.close(); f.contextDb.close(); rmSync(f.dir, { recursive: true, force: true }) })
  f.evidence.putRevision({ sourceId: f.source.id, scope: 'local:projection', uri: 'file:///note.md', raw: Buffer.from('first'), parsedText: 'first', mimeType: 'text/plain', metadata: {} })
  let crash = true
  const projection = new KnowledgeProjection({ evidenceStore: f.evidence, knowledgeStore: f.knowledge, afterUpload: async () => {
    if (!crash) return
    crash = false
    throw Object.assign(new Error('synthetic crash'), { code: 'SIMULATED_CRASH' })
  } })
  await assert.rejects(projection.runOnce(), { code: 'SIMULATED_CRASH' })
  const result = await projection.runOnce()
  assert.equal(result.duplicates, 0)
  const listed = await f.knowledge.listDocuments({ scopeId: 'local:projection', userId: 'local:projection', limit: 10 })
  assert.equal(listed.documents.length, 1)
})

test('projection completes a purge plan using the revision-to-document mapping', async t => {
  const f = fixture(t)
  t.after(async () => { await f.knowledge.close(); f.contextDb.close(); rmSync(f.dir, { recursive: true, force: true }) })
  f.evidence.putRevision({ sourceId: f.source.id, scope: 'local:projection', uri: 'file:///note.md', raw: Buffer.from('first'), parsedText: 'first', mimeType: 'text/plain', metadata: {} })
  const projection = new KnowledgeProjection({ evidenceStore: f.evidence, knowledgeStore: f.knowledge })
  await projection.runOnce()
  const plan = f.evidence.planSourcePurge({ sourceId: f.source.id, scope: 'local:projection', reason: 'revoked' })
  const completed = await projection.completePurgePlan(plan.id)
  assert.equal(completed.status, 'completed')
  assert.equal((await f.knowledge.listDocuments({ scopeId: 'local:projection', userId: 'local:projection', limit: 10 })).documents.length, 0)
})
