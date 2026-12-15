import test from 'node:test'
import assert from 'node:assert/strict'
import { createContextStore } from '../src/context/store.js'
import { createContextService } from '../src/context/service.js'

test('read search defers expiry maintenance while an asynchronous writer is active', async () => {
  const store = createContextStore({ dbPath: ':memory:' })
  const service = createContextService({ store, legacy: { list: async () => [], get: async () => [], search: async () => [] }, config: {}, defaultScope: () => 'local:busy' })
  let release
  let started
  const gate = new Promise(resolve => { release = resolve })
  const began = new Promise(resolve => { started = resolve })
  store.localWriter.registrations.set('test.async', { prepare: async () => { started(); await gate }, commit: () => ({}) })
  store.localWriter.allowedHandlerTypes.add('test.async')
  const pending = store.localWriter.executeAsync({ type: 'test.async', payload: {} })
  await began
  try {
    const result = await service.search({ scopeId: 'local:busy', query: 'memory that does not exist' })
    assert.deepEqual(result, [])
  } finally {
    release()
    await pending
    await store.close()
  }
})
