import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SourceRegistry, SourceStateStore, FileFetcher, EvidenceStore, PersistentScheduler, openSourceDatabase } from '../src/context/sources/index.ts'
import { LibKnowledgeStore } from '../src/knowledge-store.js'
import { KnowledgeProjection } from '../src/context/knowledge-projection.ts'

test('runtime purge recovery retries with exponential backoff and completes after transient failure', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-purge-backoff-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const database = openSourceDatabase(path.join(home, 'context.db'))
  const registry = new SourceRegistry({ database, homeDirectory: home })
  const evidence = new EvidenceStore({ database, registry })
  const state = new SourceStateStore({ database })
  const knowledge = new LibKnowledgeStore({ dbPath: path.join(home, 'knowledge.db'), provider: null })
  let clock = 1_000_000
  const errors = []
  const projection = new KnowledgeProjection({ evidenceStore: evidence, knowledgeStore: knowledge, tickMs: 10, now: () => clock, onError: error => errors.push(error) })
  registry.knowledgeProjection = projection
  const scheduler = new PersistentScheduler({ registry, evidenceStore: evidence, database, fetcher: new FileFetcher({ registry, stateStore: state }), stateStore: state })
  registry.scheduler = scheduler
  const source = registry.register({ type: 'file', root, scope: 'local' })
  try {
    writeFileSync(path.join(root, 'backoff.md'), 'purge backoff proof')
    await scheduler.runJob(scheduler.schedule(source.id, { runAt: 0, intervalMs: null }).id)
    await projection.runOnce()
    registry.revoke(source.id, 'backoff test')
    assert.equal(evidence.listPendingPurgePlans().length, 1)
    const originalRemove = projection.remove
    let failures = 0
    projection.remove = async () => { failures++; throw Object.assign(new Error('KNOWLEDGE_TRANSIENT'), { code: 'KNOWLEDGE_TRANSIENT' }) }
    await projection.recoverPurges()
    assert.equal(failures, 1)
    assert.equal(evidence.listPendingPurgePlans().length, 1)
    await projection.recoverPurges()
    assert.equal(failures, 1, 'immediate retry must be skipped by backoff')
    clock += 25
    await projection.recoverPurges()
    assert.equal(failures, 2)
    clock += 25
    await projection.recoverPurges()
    assert.equal(failures, 2, 'second backoff window must grow exponentially')
    clock += 45
    projection.remove = originalRemove
    await projection.recoverPurges()
    assert.equal(evidence.listPendingPurgePlans().length, 0)
    assert.equal(evidence.getSourcePurgePlan(source.id).status, 'completed')
    assert.ok(errors.length >= 2)
    assert.equal((await knowledge.searchKnowledge({ scopeId: 'local', userId: 'local', query: 'purge backoff', searchMode: 'keyword', limit: 5 })).chunks.length, 0)
  } finally { await projection.close(); await scheduler.close(); await knowledge.close(); database.close(); rmSync(home, { recursive: true, force: true }) }
})
