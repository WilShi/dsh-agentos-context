import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SourceRegistry, SourceStateStore, FileFetcher, EvidenceStore, PersistentScheduler, openSourceDatabase } from '../src/context/sources/index.ts'

test('offline volume recovery keeps the schedule and never creates deletion tombstones', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-offline-recovery-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const database = openSourceDatabase(path.join(home, 'context.db')), registry = new SourceRegistry({ database, homeDirectory: home }), evidence = new EvidenceStore({ database, registry }), state = new SourceStateStore({ database })
  const scheduler = new PersistentScheduler({ registry, evidenceStore: evidence, database, fetcher: new FileFetcher({ registry, stateStore: state }), stateStore: state })
  const source = registry.register({ type: 'file', root, scope: 'local', mode: 'poll', pollIntervalMs: 300000 })
  try {
    writeFileSync(path.join(root, 'safe.md'), 'safe')
    await scheduler.runJob(scheduler.schedule(source.id, { runAt: 0, intervalMs: 300000 }).id)
    renameSync(root, root + '-offline')
    const offline = scheduler.schedule(source.id, { runAt: 0, intervalMs: 300000, dedupe: false })
    await assert.rejects(scheduler.runJob(offline.id), { code: 'SOURCE_OFFLINE' })
    assert.equal(scheduler.getJob(offline.id).status, 'queued')
    assert.equal(scheduler.getJob(offline.id).attempts, 0)
    assert.equal(evidence.db.all('SELECT id FROM evidence_tombstones').length, 0)
    renameSync(root + '-offline', root)
    await scheduler.runJob(offline.id)
    assert.equal(scheduler.getJob(offline.id).status, 'succeeded')
    assert.equal(evidence.db.all('SELECT id FROM evidence_tombstones').length, 0)
  } finally { await scheduler.close(); database.close(); rmSync(home, { recursive: true, force: true }) }
})
