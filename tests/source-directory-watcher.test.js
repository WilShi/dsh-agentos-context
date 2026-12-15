import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SourceRegistry, openSourceDatabase } from '../src/context/sources/index.ts'
import { SourceDirectoryWatcher } from '../src/context/source-directory-watcher.ts'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
function schedulerFixture() {
  return {
    frequencies: [], jobs: [], running: [], cancelled: [],
    setFrequency(sourceId, intervalMs, enabled) { this.frequencies.push({ sourceId, intervalMs, enabled }); return { sourceId, intervalMs, enabled } },
    schedule(sourceId, options) { const job = { id: 'job:' + (this.jobs.length + 1), duplicate: false }; this.jobs.push({ sourceId, options, id: job.id }); return job },
    async runJob(jobId) { this.running.push(jobId); return { jobId, status: 'succeeded' } },
    cancelSource(sourceId, reason) { this.cancelled.push({ sourceId, reason }); return { cancelled: 1, aborted: 0 } },
  }
}

test('watch events mark dirty and invoke full reconciliation without direct fetches', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-watch-home-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const db = openSourceDatabase(':memory:'), registry = new SourceRegistry({ database: db, homeDirectory: home }), scheduler = schedulerFixture()
  let listener, closed = false
  const watcher = new SourceDirectoryWatcher({ registry, scheduler, debounceMs: 10, watchImpl: (_root, _options, callback) => { listener = callback; return { on() {}, close() { closed = true } } } })
  registry.watcher = watcher; registry.scheduler = scheduler
  try {
    watcher.start()
    const source = registry.register({ type: 'file', root, scope: 'local', mode: 'poll', pollIntervalMs: 300000 })
    writeFileSync(path.join(root, 'new.md'), 'new after watch')
    listener()
    await wait(40)
    assert.ok(scheduler.frequencies.some(item => item.sourceId === source.id && item.intervalMs === 300000))
    assert.ok(scheduler.jobs.some(item => item.sourceId === source.id))
    assert.ok(scheduler.running.length >= 1)
    registry.revokeDirectory(source.id, 'local')
    assert.equal(closed, true)
    assert.deepEqual(scheduler.cancelled, [{ sourceId: source.id, reason: 'SOURCE_REVOKED' }])
  } finally { await watcher.close(); db.close(); rmSync(home, { recursive: true, force: true }) }
})



test('real native fs.watch includes a new file without a direct fetch call', { skip: process.platform === 'linux' ? 'recursive native watch is unavailable on this host' : false }, async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-real-watch-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const db = openSourceDatabase(':memory:'), registry = new SourceRegistry({ database: db, homeDirectory: home }), scheduler = schedulerFixture()
  const watcher = new SourceDirectoryWatcher({ registry, scheduler, debounceMs: 20 })
  registry.watcher = watcher; registry.scheduler = scheduler
  try {
    watcher.start()
    registry.register({ type: 'file', root, scope: 'local', mode: 'poll', pollIntervalMs: 300000 })
    await wait(50)
    const initial = scheduler.running.length
    writeFileSync(path.join(root, 'native-new.md'), 'native event')
    const deadline = Date.now() + 2500
    while (scheduler.running.length <= initial && Date.now() < deadline) await wait(25)
    assert.ok(scheduler.running.length > initial, 'native fs.watch should schedule a full reconciliation')
  } finally { await watcher.close(); db.close(); rmSync(home, { recursive: true, force: true }) }
})

test('watch unavailable falls back to persistent periodic reconciliation', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-watch-fallback-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const db = openSourceDatabase(':memory:'), registry = new SourceRegistry({ database: db, homeDirectory: home }), scheduler = schedulerFixture(), errors = []
  const watcher = new SourceDirectoryWatcher({ registry, scheduler, debounceMs: 10, onError: error => errors.push(error), watchImpl: () => { throw Object.assign(new Error('unsupported'), { code: 'ERR_FEATURE_UNAVAILABLE' }) } })
  try {
    registry.register({ type: 'file', root, scope: 'local', mode: 'poll', pollIntervalMs: 300000 })
    watcher.start()
    await wait(40)
    assert.ok(errors.some(error => error.code === 'WATCH_UNAVAILABLE'))
    assert.ok(scheduler.frequencies.length >= 1)
    assert.ok(scheduler.running.length >= 1)
  } finally { await watcher.close(); db.close(); rmSync(home, { recursive: true, force: true }) }
})
