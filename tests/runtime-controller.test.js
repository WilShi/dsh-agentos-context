import test from 'node:test'
import assert from 'node:assert/strict'
import { RuntimeController } from '../src/context/runtime-controller.ts'

function component() {
  const calls = []
  return { calls, pause() { calls.push('pause') }, resume() { calls.push('resume') }, stop() { calls.push('stop') } }
}

test('runtime pause, safe stop and resume require current revisions and invoke components', async () => {
  const runtime = new RuntimeController({ now: () => 1000 })
  const worker = component()
  runtime.register(worker)
  const paused = await runtime.control({ action: 'pause', expectedRevision: 1 })
  assert.equal(paused.state, 'Paused')
  assert.equal(paused.revision, 2)
  await assert.rejects(runtime.control({ action: 'resume', expectedRevision: 1 }), { code: 'REVISION_CONFLICT' })
  await runtime.control({ action: 'safeStop', expectedRevision: 2, confirmation: '安全停止' })
  assert.equal(runtime.snapshot().state, 'SafeStopped')
  await runtime.control({ action: 'resume', expectedRevision: 3 })
  assert.equal(runtime.snapshot().state, 'Running')
  assert.deepEqual(worker.calls, ['pause', 'pause', 'stop', 'resume'])
})

test('runtime starts safely and enters Running only after markRunning', async () => {
  const runtime = new RuntimeController({ initialState: 'SafeStopped', now: () => 1000 })
  assert.equal(runtime.snapshot().state, 'SafeStopped')
  const running = await runtime.markRunning()
  assert.equal(running.state, 'Running')
  assert.equal(running.revision, 2)
  await runtime.close()
})

test('runtime pause and safe stop persist across process restarts', async () => {
  const saved = { state: null, revision: 0, updatedAt: 0 }
  const database = { get: () => saved.state ? { state: saved.state, revision: saved.revision, updated_at: saved.updatedAt } : undefined }
  const persist = snapshot => { saved.state = snapshot.state; saved.revision = snapshot.revision; saved.updatedAt = snapshot.updatedAt }
  const first = new RuntimeController({ database, persist, initialState: 'SafeStopped', now: () => 1000 })
  assert.equal(first.shouldStart, true)
  await first.markRunning()
  await first.control({ action: 'pause', expectedRevision: 2 })
  const second = new RuntimeController({ database, persist, initialState: 'SafeStopped', now: () => 1000 })
  assert.equal(second.snapshot().state, 'Paused')
  assert.equal(second.shouldStart, false)
  await second.control({ action: 'resume', expectedRevision: 3 })
  await second.control({ action: 'safeStop', expectedRevision: 4, confirmation: '安全停止' })
  const third = new RuntimeController({ database, persist, initialState: 'SafeStopped', now: () => 1000 })
  assert.equal(third.snapshot().state, 'SafeStopped')
  assert.equal(third.shouldStart, false)
})

test('safe stop requires confirmation and invalid transitions have no side effects', async () => {
  const runtime = new RuntimeController()
  const worker = component()
  runtime.register(worker)
  await assert.rejects(runtime.control({ action: 'safeStop', expectedRevision: 1 }), { code: 'CONFIRMATION_REQUIRED' })
  await assert.rejects(runtime.control({ action: 'resume', expectedRevision: 1 }), { code: 'INVALID_STATE_TRANSITION' })
  assert.equal(runtime.snapshot().state, 'Running')
  assert.deepEqual(worker.calls, [])
})

test('component failure rolls back completed transitions and keeps the old runtime state', async () => {
  const runtime = new RuntimeController()
  const first = component()
  const second = component()
  second.pause = () => { throw new Error('synthetic pause failure') }
  runtime.register(first)
  runtime.register(second)
  await assert.rejects(runtime.control({ action: 'pause', expectedRevision: 1 }), /synthetic pause failure/)
  assert.equal(runtime.snapshot().state, 'Running')
  assert.equal(runtime.snapshot().revision, 1)
  assert.deepEqual(first.calls, ['pause', 'resume'])
})
