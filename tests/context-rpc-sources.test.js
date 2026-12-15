import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, realpathSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createContextRpcHandler } from '../src/context/rpc-service.js'
import { SourceRegistry, openSourceDatabase } from '../src/context/sources/index.ts'
import { EvidenceStore } from '../src/context/evidence-store.ts'
import { PersistentScheduler } from '../src/context/source-scheduler.ts'

test('sources, tasks and devices RPC expose live authorized state', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-source-rpc-'))
  const db = openSourceDatabase(':memory:')
  const registry = new SourceRegistry({ database: db, now: () => 1000, homeDirectory: path.join(dir, 'home') })
  mkdirSync(path.join(dir, 'home', 'Documents'), { recursive: true })
  const source = registry.register({ type: 'file', root: dir, scope: 'local:test' })
  const evidence = new EvidenceStore({ database: db, registry, now: () => 1000 })
  const scheduler = new PersistentScheduler({ registry, evidenceStore: evidence, database: db, fetcher: { async fetch(sourceId) { return { sourceId, scope: 'local:test', sourceType: 'file', items: [], unchanged: 0, notModified: false } } }, now: () => 1000 })
  const job = scheduler.schedule(source.id, { runAt: 0, intervalMs: null })
  const security = { public: { roster: { devices: [{ deviceId: 'device:test', deviceGeneration: 1, status: 'active', scope: 'local:test' }] } } }
  const handler = createContextRpcHandler({ service: {}, config: {}, sources: { registry, scheduler, directoryGrantValidator: () => ({ directoryIds: ['documents'] }) }, security })
  t.after(async () => { await scheduler.close(); db.close(); rmSync(dir, { recursive: true, force: true }) })
  const sources = await handler('sources/list', { scopeId: 'local:test' })
  assert.equal(sources.length, 1)
  assert.equal(sources[0].id, source.id)
  assert.equal(sources[0].location, realpathSync(dir))
  const recommendations = await handler('sources/recommendations', { scopeId: 'local:test' })
  assert.equal(recommendations.items.find(item => item.id === 'documents').selected, true)
  await assert.rejects(handler('sources/grant-directory', { scopeId: 'local:test' }), { code: 'NATIVE_GRANT_REQUIRED' })
  const granted = await handler('sources/grant-directory', { scopeId: 'local:test', grantTicket: 'synthetic-native-ticket' })
  assert.equal(granted.items[0].mode, 'poll')
  assert.equal(granted.items[0].config.access, 'read-only')
  assert.equal(granted.items[0].config.allowCloudUpload, false)
  assert.equal((await handler('sources/list', { scopeId: 'local:test' })).length, 2)
  const revoked = await handler('sources/revoke-directory', { scopeId: 'local:test', sourceId: granted.items[0].id })
  assert.equal(revoked.source.status, 'revoked')
  const tasks = await handler('tasks/list', { scopeId: 'local:test', limit: 10 })
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].id, job.id)
  assert.equal(tasks[0].title, source.id)
  assert.equal(tasks[0].status, 'queued')
  const devices = await handler('devices/list', {})
  assert.equal(devices[0].deviceId, 'device:test')
})

test('source and task metadata is filtered by authenticated principal scopes', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-source-scope-'))
  const db = openSourceDatabase(':memory:')
  const registry = new SourceRegistry({ database: db, now: () => 1000 })
  const sourceA = registry.register({ type: 'file', root: dir, scope: 'local:a' })
  const sourceB = registry.register({ type: 'file', root: dir, scope: 'local:b' })
  const evidence = new EvidenceStore({ database: db, registry, now: () => 1000 })
  const fetcher = { async fetch(sourceId) { return { sourceId, scope: sourceId === sourceA.id ? 'local:a' : 'local:b', sourceType: 'file', items: [], unchanged: 0, notModified: true } } }
  const scheduler = new PersistentScheduler({ registry, evidenceStore: evidence, database: db, fetcher, now: () => 1000 })
  scheduler.schedule(sourceA.id, { runAt: 0, intervalMs: null }); scheduler.schedule(sourceB.id, { runAt: 0, intervalMs: null })
  const handler = createContextRpcHandler({ service: {}, config: {}, sources: { registry, scheduler }, authenticator: () => ({
    issuer: 'test-issuer', subject: 'alice', deviceId: 'device-1', audience: 'agentos-context', sessionId: 'session-1',
    scopeIds: ['local:a'], externalScopeIds: [], capabilities: ['rpc:read', 'rpc:write'], notAfter: null,
  }) })
  try {
    const sources = await handler('sources/list', {})
    assert.deepEqual(sources.map(item => item.id), [sourceA.id])
    assert.equal(JSON.stringify(sources).includes(sourceB.id), false)
    const tasks = await handler('tasks/list', {})
    assert.deepEqual(tasks.map(item => item.title), [sourceA.id])
    await assert.rejects(handler('sources/list', { scopeId: 'local:b' }), { code: 'SCOPE_FORBIDDEN' })
  } finally { await scheduler.close(); db.close(); rmSync(dir, { recursive: true, force: true }) }
})
