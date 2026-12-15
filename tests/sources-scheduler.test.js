import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EvidenceStore } from '../src/context/evidence-store.ts'
import { PersistentScheduler } from '../src/context/source-scheduler.ts'
import { SourceRegistry, openSourceDatabase, sha256 } from '../src/context/sources/index.ts'

function fixture(t, options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-source-scheduler-'))
  const db = openSourceDatabase(options.dbPath ?? ':memory:')
  let now = 1_000
  const clock = () => now
  const registry = new SourceRegistry({ database: db, now: clock })
  const evidence = new EvidenceStore({ database: db, registry, now: clock })
  const source = registry.register({ type: 'file', root: dir, scope: 'local:scheduler' })
  const calls = []
  const fetcher = {
    async fetch(sourceId) {
      calls.push(sourceId)
      if (options.failWith) throw Object.assign(new Error(options.failWith), { code: options.failWith })
      const raw = Buffer.from('synthetic scheduled content')
      return {
        sourceId, scope: 'local:scheduler', sourceType: 'file', fetchedAtMs: clock(), fetchedAt: new Date(clock()).toISOString(),
        items: [{ uri: 'file:///scheduled-note.md', name: 'scheduled-note.md', raw, mimeType: 'text/plain', parsedText: raw.toString(), contentHash: sha256(raw), metadata: {} }],
        unchanged: 0, notModified: false,
      }
    },
  }
  const scheduler = new PersistentScheduler({ registry, evidenceStore: evidence, fetcher, database: db, now: clock, schedulerId: 'scheduler:test', incarnationId: 'incarnation:test', leaseMs: 50, tickMs: 10, retryBaseMs: 1 })
  t.after(async () => {
    await scheduler.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, db, registry, evidence, source, scheduler, calls, setNow: value => { now = value } }
}

test('scheduler persists successful jobs and checkpoints without duplicate execution', async t => {
  const f = fixture(t)
  const scheduled = f.scheduler.schedule(f.source.id, { runAt: 0, intervalMs: null })
  assert.equal(scheduled.status, 'queued')
  const results = await f.scheduler.runDue()
  assert.equal(results[0].status, 'succeeded')
  assert.equal(f.calls.length, 1)
  assert.equal(f.evidence.query({ sourceId: f.source.id }).length, 1)
  assert.equal(f.scheduler.getJob(scheduled.id).status, 'succeeded')
  assert.ok(f.scheduler.checkpoint(f.source.id).lastJobId)
  assert.deepEqual(await f.scheduler.runDue(), [])
  assert.equal(f.calls.length, 1)
})

test('expired running leases are recovered and replayed once', async t => {
  const f = fixture(t)
  const scheduled = f.scheduler.schedule(f.source.id, { runAt: 0, intervalMs: null })
  f.db.run("UPDATE source_jobs SET status='running',lease_epoch=1,lease_owner='old',lease_incarnation='old',lease_until=1 WHERE id=?", scheduled.id)
  assert.equal(f.scheduler.recover().recovered, 1)
  const results = await f.scheduler.runDue()
  assert.equal(results[0].status, 'succeeded')
  assert.equal(f.calls.length, 1)
  assert.ok(f.scheduler.getJob(scheduled.id).recoveryCount >= 1)
})

test('terminal failures can be retried explicitly without creating another job', async t => {
  const f = fixture(t, { failWith: 'INVALID_FEED' })
  const scheduled = f.scheduler.schedule(f.source.id, { runAt: 0, maxAttempts: 1 })
  const first = await f.scheduler.runDue()
  assert.equal(first[0].status, 'error')
  assert.equal(f.scheduler.getJob(scheduled.id).status, 'failed')
  f.scheduler.retry(scheduled.id, { runAt: 0 })
  const second = await f.scheduler.runDue()
  assert.equal(second[0].status, 'error')
  assert.equal(f.scheduler.getJob(scheduled.id).attempts, 1)
  assert.equal(f.scheduler.listJobs({ sourceId: f.source.id }).length, 1)
})

test('cancelled jobs never invoke the fetcher', async t => {
  const f = fixture(t)
  const scheduled = f.scheduler.schedule(f.source.id, { runAt: 0 })
  f.scheduler.cancel(scheduled.id)
  assert.equal(f.scheduler.getJob(scheduled.id).status, 'cancelled')
  await f.scheduler.runDue()
  assert.equal(f.calls.length, 0)
})

test('a live lease prevents a second scheduler from claiming the same job', async t => {
  const f = fixture(t)
  const scheduled = f.scheduler.schedule(f.source.id, { runAt: 0 })
  f.db.run("UPDATE source_jobs SET status='running',lease_epoch=2,lease_owner='other',lease_incarnation='other',lease_until=999999 WHERE id=?", scheduled.id)
  assert.throws(() => f.scheduler.runJob(scheduled.id), { code: 'JOB_LEASED' })
  assert.equal(f.calls.length, 0)
})

test('frequency changes cancel queued work and a new scheduler resumes the persisted checkpoint', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-scheduler-restart-'))
  const dbPath = path.join(dir, 'scheduler.db')
  const first = fixture(t, { dbPath })
  const scheduled = first.scheduler.schedule(first.source.id, { runAt: 0, intervalMs: null })
  await first.scheduler.runDue()
  assert.equal(first.scheduler.getJob(scheduled.id).status, 'succeeded')
  first.scheduler.setFrequency(first.source.id, 10_000, false)
  assert.equal(first.scheduler.getJob(scheduled.id).status, 'succeeded')
  const db = openSourceDatabase(dbPath)
  const registry = new SourceRegistry({ database: db, now: () => 2_000 })
  const evidence = new EvidenceStore({ database: db, registry, now: () => 2_000 })
  const fetcher = { fetch: async () => { throw new Error('must not run a completed job') } }
  const restarted = new PersistentScheduler({ registry, evidenceStore: evidence, fetcher, database: db, now: () => 2_000, schedulerId: 'scheduler:restarted', incarnationId: 'incarnation:restarted' })
  t.after(async () => { await restarted.close(); db.close(); rmSync(dir, { recursive: true, force: true }) })
  assert.ok(restarted.checkpoint(first.source.id).lastJobId)
  assert.deepEqual(await restarted.runDue(), [])
})
