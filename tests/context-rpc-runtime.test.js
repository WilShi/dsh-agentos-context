import test from 'node:test'
import assert from 'node:assert/strict'
import { createContextRpcHandler } from '../src/context/rpc-service.js'
import { RuntimeController } from '../src/context/runtime-controller.ts'

function fixture() {
  const calls = []
  const runtime = new RuntimeController({ now: () => 1000 })
  runtime.register({ pause() { calls.push('pause') }, resume() { calls.push('resume') }, stop() { calls.push('stop') } })
  const handler = createContextRpcHandler({ service: {}, config: {}, runtime })
  return { calls, runtime, handler }
}

test('runtime RPC controls actual registered components with effect authorization', async () => {
  const f = fixture()
  assert.deepEqual(await f.handler('runtime/get', {}), { state: 'Running', revision: 1, updatedAt: 1000 })
  const paused = await f.handler('runtime/control', { action: 'pause', expectedRevision: 1 })
  assert.equal(paused.state, 'Paused')
  const stopped = await f.handler('runtime/control', { action: 'safeStop', expectedRevision: 2, confirmation: '安全停止' })
  assert.equal(stopped.state, 'SafeStopped')
  const resumed = await f.handler('runtime/control', { action: 'resume', expectedRevision: 3 })
  assert.equal(resumed.state, 'Running')
  assert.deepEqual(f.calls, ['pause', 'pause', 'stop', 'resume'])
})

test('runtime RPC rejects stale revisions and missing safe-stop confirmation', async () => {
  const f = fixture()
  await assert.rejects(f.handler('runtime/control', { action: 'safeStop', expectedRevision: 1 }), { code: 'CONFIRMATION_REQUIRED' })
  await f.handler('runtime/control', { action: 'pause', expectedRevision: 1 })
  await assert.rejects(f.handler('runtime/control', { action: 'resume', expectedRevision: 1 }), { code: 'REVISION_CONFLICT' })
  assert.equal(f.runtime.snapshot().state, 'Paused')
})
