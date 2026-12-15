import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import net from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { generateDeviceKeyPair, generateRootKeyPair } from '../src/context/e2ee.ts'
import { DeviceRosterManager } from '../src/context/multi-device/roster.ts'

const childPath = path.resolve('tests/fixtures/md-tcp-child.mjs')
const vaultId = 'vault:tcp-test', scope = 'local:tcp-test'
function startChild(dir, name, identity, trust, rootPublicKey) {
  const child = fork(childPath, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  let sequence = 0
  const pending = new Map(), events = new Map()
  child.on('message', message => {
    if (message.event) {
      const list = events.get(message.recordId) ?? []
      events.set(message.recordId, [...list, message])
      return
    }
    const entry = pending.get(message.id); if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code }))
    else entry.resolve(message.value)
  })
  function call(type, payload = {}) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('child timeout: ' + type)) }, 10000)
      pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value) }, reject: error => { clearTimeout(timer); reject(error) } })
      child.send({ id, type, ...payload })
    })
  }
  async function waitEvent(recordId, eventName) {
    const existing = events.get(recordId) ?? []
    const found = existing.find(event => event.event === eventName)
    if (found) return found
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('event timeout: ' + eventName)), 10000)
      const listener = message => {
        if (message.recordId !== recordId || message.event !== eventName) return
        clearTimeout(timer); child.off('message', listener); resolve(message)
      }
      child.on('message', listener)
    })
  }
  return { child, call, waitEvent, close: () => call('close') }
}
function identityFor(device, trust) { return { vaultId, device, deviceGeneration: 1, roster: trust.roster.roster, previousRoster: null } }

test('signed records converge over a real loopback TCP relay and reject replayed packets', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-md-tcp-'))
  const sockets = new Set()
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.on('data', data => {
      for (const peer of sockets) if (peer !== socket) peer.write(data)
    })
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => sockets.delete(socket))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const root = generateRootKeyPair(), alice = generateDeviceKeyPair('device:tcp-alice'), bob = generateDeviceKeyPair('device:tcp-bob')
  const manager = new DeviceRosterManager({ root, vaultId, scope })
  manager.publish([{ device: alice, deviceGeneration: 1, role: 'writer' }, { device: bob, deviceGeneration: 1, role: 'writer' }], { notAfter: Date.now() + 86_400_000 })
  const trust = manager.trustBundle()
  const a = startChild(dir, 'alice', identityFor(alice, trust), trust, root.rootPublicKey)
  const b = startChild(dir, 'bob', identityFor(bob, trust), trust, root.rootPublicKey)
  try {
    await a.call('init', { directory: dir, name: 'alice', vaultId, scope, rootPublicKey: root.rootPublicKey, trust, identity: identityFor(alice, trust) })
    await b.call('init', { directory: dir, name: 'bob', vaultId, scope, rootPublicKey: root.rootPublicKey, trust, identity: identityFor(bob, trust) })
    await a.call('connect', { port }); await b.call('connect', { port })
    const first = await a.call('create', { payload: { value: 'from-tcp-alice' } })
    await b.waitEvent(first.recordId, 'ingested')
    const second = await b.call('create', { payload: { value: 'from-tcp-bob' } })
    await a.waitEvent(second.recordId, 'ingested')
    const [sa, sb] = await Promise.all([a.call('snapshot'), b.call('snapshot')])
    assert.equal(sa.records.length, 2); assert.equal(sb.records.length, 2)
    assert.equal(sa.heads.length, 2); assert.equal(sb.heads.length, 2)
    for (const peer of sockets) peer.write(JSON.stringify({ kind: 'sync', record: first.record, head: first.head }) + '\n')
    await b.waitEvent(first.recordId, 'ingest-error')
    await a.close(); await b.close()
  } finally {
    for (const child of [a.child, b.child]) if (child.connected) child.kill()
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})
