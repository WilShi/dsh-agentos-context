import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DirectoryGrantBroker } from '../desktop/directory-grants.mjs'

test('native directory tickets are one-time, scoped, expiring and do not expose capabilities', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-native-grants-'))
  mkdirSync(path.join(home, 'Documents')); mkdirSync(path.join(home, 'Desktop'))
  let now = 1000
  const broker = new DirectoryGrantBroker({ homeDirectory: home, now: () => now, ttlMs: 50, picker: async () => ({ paths: [path.join(home, 'Documents')], bookmarks: ['native-bookmark-secret'] }) })
  try {
    const ticket = await broker.pick({ scopeId: 'local', directoryIds: ['documents'] })
    assert.ok(ticket.ticketId)
    assert.equal(Object.hasOwn(ticket, 'paths'), false)
    assert.equal(Object.hasOwn(ticket, 'bookmarks'), false)
    assert.throws(() => broker.consume({ ticketId: ticket.ticketId, scopeId: 'other' }), { code: 'NATIVE_GRANT_REQUIRED' })
    assert.deepEqual(broker.consume({ ticketId: ticket.ticketId, scopeId: 'local' }), { directoryIds: ['documents'] })
    assert.throws(() => broker.consume({ ticketId: ticket.ticketId, scopeId: 'local' }), { code: 'NATIVE_GRANT_REQUIRED' })
    const second = await broker.pick({ scopeId: 'local', directoryIds: ['documents'] })
    now += 51
    assert.throws(() => broker.consume({ ticketId: second.ticketId, scopeId: 'local' }), { code: 'NATIVE_GRANT_REQUIRED' })
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('native picker rejects self-reported or mismatched paths', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-native-mismatch-'))
  mkdirSync(path.join(home, 'Documents')); mkdirSync(path.join(home, 'Desktop'))
  const broker = new DirectoryGrantBroker({ homeDirectory: home, picker: async () => ({ paths: [path.join(home, 'Desktop')] }) })
  try { await assert.rejects(broker.pick({ scopeId: 'local', directoryIds: ['documents'] }), { code: 'NATIVE_GRANT_REQUIRED' }) }
  finally { rmSync(home, { recursive: true, force: true }) }
})
