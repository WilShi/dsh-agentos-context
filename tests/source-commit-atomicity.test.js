import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { SourceRegistry, SourceStateStore, FileFetcher, EvidenceStore, PersistentScheduler, openSourceDatabase } from '../src/context/sources/index.ts'

function setup(dbPath, home) {
  const database = openSourceDatabase(dbPath)
  const registry = new SourceRegistry({ database, homeDirectory: home })
  const evidence = new EvidenceStore({ database, registry })
  const state = new SourceStateStore({ database })
  const fetcher = new FileFetcher({ registry, stateStore: state })
  const scheduler = new PersistentScheduler({ registry, evidenceStore: evidence, database, fetcher, stateStore: state })
  registry.scheduler = scheduler
  return { database, registry, evidence, state, scheduler }
}

test('evidence, fetch state and tombstones commit only after successful evidence ingestion', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-commit-atomic-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const f = setup(path.join(home, 'context.db'), home)
  const source = f.registry.register({ type: 'file', root, scope: 'local' })
  const file = path.join(root, 'safe.md')
  writeFileSync(file, 'one')
  const uri = pathToFileURL(realpathSync(file)).href
  const originalIngest = f.evidence.ingest
  try {
    const first = f.scheduler.schedule(source.id, { runAt: 0, intervalMs: null })
    f.evidence.ingest = () => { throw new Error('COMMIT_INJECTED') }
    await assert.rejects(f.scheduler.runJob(first.id), /COMMIT_INJECTED/u)
    assert.equal(f.state.get(source.id, uri), null)
    f.evidence.ingest = originalIngest
    await f.scheduler.runJob(first.id)
    const firstHash = f.state.get(source.id, uri).contentHash
    assert.ok(firstHash)
    assert.equal(f.evidence.db.all('SELECT id FROM evidence_revisions').length, 1)
    writeFileSync(file, 'two')
    const second = f.scheduler.schedule(source.id, { runAt: 0, intervalMs: null, dedupe: false })
    f.evidence.ingest = () => { throw new Error('COMMIT_INJECTED_SECOND') }
    await assert.rejects(f.scheduler.runJob(second.id), /COMMIT_INJECTED_SECOND/u)
    assert.equal(f.state.get(source.id, uri).contentHash, firstHash)
    assert.equal(f.evidence.db.all('SELECT id FROM evidence_revisions').length, 1)
    f.evidence.ingest = originalIngest
    await f.scheduler.runJob(second.id)
    assert.notEqual(f.state.get(source.id, uri).contentHash, firstHash)
    assert.equal(f.evidence.db.all('SELECT id FROM evidence_revisions').length, 2)
    rmSync(file)
    const third = f.scheduler.schedule(source.id, { runAt: 0, intervalMs: null, dedupe: false })
    f.evidence.ingest = () => { throw new Error('COMMIT_INJECTED_DELETE') }
    await assert.rejects(f.scheduler.runJob(third.id), /COMMIT_INJECTED_DELETE/u)
    assert.equal(f.state.get(source.id, uri).metadata.deleted, false)
    f.evidence.ingest = originalIngest
    await f.scheduler.runJob(third.id)
    assert.equal(f.state.get(source.id, uri).metadata.deleted, true)
    assert.equal(f.evidence.db.all('SELECT id FROM evidence_tombstones').length, 1)
  } finally { f.evidence.ingest = originalIngest; await f.scheduler.close(); f.database.close(); rmSync(home, { recursive: true, force: true }) }
})

test('files deleted while stopped produce a tombstone after persistent restart', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-restart-delete-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const dbPath = path.join(home, 'context.db')
  const first = setup(dbPath, home), source = first.registry.register({ type: 'file', root, scope: 'local' })
  const file = path.join(root, 'safe.md'); writeFileSync(file, 'persistent')
  try {
    const job = first.scheduler.schedule(source.id, { runAt: 0, intervalMs: null })
    await first.scheduler.runJob(job.id)
    await first.scheduler.close(); first.database.close()
    rmSync(file)
    const restarted = setup(dbPath, home)
    try {
      const next = restarted.scheduler.schedule(source.id, { runAt: 0, intervalMs: null })
      await restarted.scheduler.runJob(next.id)
      assert.equal(restarted.state.get(source.id, pathToFileURL(realpathSync(root)).href.replace(/\/$/u, '') + '/safe.md')?.metadata?.deleted, true)
      assert.equal(restarted.evidence.db.all('SELECT id FROM evidence_tombstones').length, 1)
    } finally { await restarted.scheduler.close(); restarted.database.close() }
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('revocation and purge intent are atomic and queued jobs are cancelled', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-purge-atomic-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const f = setup(path.join(home, 'context.db'), home), source = f.registry.register({ type: 'file', root, scope: 'local' })
  try {
    writeFileSync(path.join(root, 'safe.md'), 'evidence')
    const job = f.scheduler.schedule(source.id, { runAt: 0, intervalMs: null })
    await f.scheduler.runJob(job.id)
    const next = f.scheduler.schedule(source.id, { runAt: 0, intervalMs: null, dedupe: false })
    const originalPlan = f.evidence.planSourcePurge
    f.evidence.planSourcePurge = () => { throw Object.assign(new Error('PURGE_INJECTED'), { code: 'PURGE_INJECTED' }) }
    const failed = f.registry.revokeDirectory(source.id, 'local')
    assert.equal(failed.source.status, 'revoked')
    assert.equal(failed.purgeError.code, 'PURGE_INJECTED')
    assert.equal(f.scheduler.getJob(next.id).status, 'cancelled')
    assert.throws(() => f.registry.assertActive(source.id, 'local'), { code: 'SOURCE_REVOKED' })
    f.evidence.planSourcePurge = originalPlan
    f.registry.recoverPurges()
    const revoked = f.registry.revokeDirectory(source.id, 'local')
    assert.equal(revoked.source.status, 'revoked')
    assert.equal(f.evidence.listPendingPurgePlans().length, 1)
  } finally { await f.scheduler.close(); f.database.close(); rmSync(home, { recursive: true, force: true }) }
})
