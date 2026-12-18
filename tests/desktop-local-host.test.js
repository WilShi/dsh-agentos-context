import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createLocalHost } from '../desktop/local-host.mjs'

test('standalone desktop host uses real RPC for memory and runtime', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentos-desktop-host-test-'))
  const host = await createLocalHost({ dataDir: dir })
  try {
    const saved = await host.rpc('memory/save', { scopeId: 'local:desktop', content: 'standalone desktop memory marker', kind: 'fact' })
    assert.equal(saved.ok, true)
    const found = await host.rpc('memory/search', { scopeId: 'local:desktop', query: 'standalone desktop memory marker', limit: 5 })
    assert.equal(found.ok, true)
    const values = Array.isArray(found.value) ? found.value : found.value?.items ?? []
    assert.equal(values.length, 1)
    assert.equal(values[0].content, 'standalone desktop memory marker')
    const runtime = await host.rpc('runtime/get', {})
    assert.equal(runtime.value.state, 'Running')
    const health = await host.rpc('ops/health', {})
    assert.equal(health.ok, true)
    assert.equal(health.value.integrity.ok, true)
    assert.equal(host.routes.length, 58)
  } finally {
    await host.close()
    await rm(dir, { recursive: true, force: true })
  }
})
