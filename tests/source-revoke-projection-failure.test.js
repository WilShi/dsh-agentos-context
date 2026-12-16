import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SourceRegistry, SourceStateStore, FileFetcher, EvidenceStore, PersistentScheduler, openSourceDatabase } from '../src/context/sources/index.ts'

test('source revocation completes and plans purge even when projection revokeSource throws', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-revoke-projection-fail-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const database = openSourceDatabase(path.join(home, 'context.db'))
  const registry = new SourceRegistry({ database, homeDirectory: home })
  const evidence = new EvidenceStore({ database, registry })
  registry.attachEvidenceStore(evidence)
  const state = new SourceStateStore({ database })
  const scheduler = new PersistentScheduler({ registry, evidenceStore: evidence, database, fetcher: new FileFetcher({ registry, stateStore: state }), stateStore: state })
  registry.scheduler = scheduler
  registry.knowledgeProjection = { revokeSource: () => { throw Object.assign(new Error('KNOWLEDGE_DOWN'), { code: 'KNOWLEDGE_DOWN' }) } }
  const source = registry.register({ type: 'file', root, scope: 'local' })
  try {
    writeFileSync(path.join(root, 'proof.md'), 'revocation projection failure proof')
    await scheduler.runJob(scheduler.schedule(source.id, { runAt: 0, intervalMs: null }).id)
    const revoked = registry.revoke(source.id, 'projection down test')
    assert.equal(revoked.source.status, 'revoked')
    assert.ok(revoked.purgePlan, 'purge plan must still be created when projection revoke throws')
    assert.equal(registry.projectionRevocationError, 'KNOWLEDGE_DOWN')
    assert.deepEqual(evidence.query({ sourceId: source.id }), [], 'evidence hidden immediately by registry status')
    assert.equal(evidence.query({ sourceId: source.id, includeRevoked: true, includeTombstoned: true }).length, 1)
  } finally { await scheduler.close(); database.close(); rmSync(home, { recursive: true, force: true }) }
})
