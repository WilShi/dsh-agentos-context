import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { generateDeviceKeyPair, generateRootKeyPair } from '../src/context/e2ee.ts'
import { DeviceRosterManager } from '../src/context/multi-device/roster.ts'

const childPath = path.resolve('tests/fixtures/md-process-child.mjs')
const vaultId = 'vault:process-test'
const scope = 'local:process-test'

function startChild(dir, name, identity, trust, rootPublicKey) {
  const child = fork(childPath, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  let sequence = 0
  const pending = new Map()
  child.on('message', message => {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code }))
    else entry.resolve(message.value)
  })
  function call(type, payload = {}) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('child request timeout: ' + type)) }, 10000)
      pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value) }, reject: error => { clearTimeout(timer); reject(error) } })
      child.send({ id, type, ...payload })
    })
  }
  return { child, call, async close() { await call('close') } }
}

function identityFor(device, trust) {
  return { vaultId, device, deviceGeneration: 1, roster: trust.roster.roster, previousRoster: null }
}

test('two independent processes synchronize signed records and restore read-only state', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-md-process-'))
  const root = generateRootKeyPair()
  const alice = generateDeviceKeyPair('device:alice')
  const bob = generateDeviceKeyPair('device:bob')
  const manager = new DeviceRosterManager({ root, vaultId, scope })
  manager.publish([
    { device: alice, deviceGeneration: 1, role: 'writer' },
    { device: bob, deviceGeneration: 1, role: 'writer' },
  ], { notAfter: Date.now() + 86_400_000 })
  const trust = manager.trustBundle()
  const a = startChild(dir, 'alice', identityFor(alice, trust), trust, root.rootPublicKey)
  const b = startChild(dir, 'bob', identityFor(bob, trust), trust, root.rootPublicKey)
  try {
    await a.call('init', { directory: dir, name: 'alice', vaultId, scope, rootPublicKey: root.rootPublicKey, trust, identity: identityFor(alice, trust) })
    await b.call('init', { directory: dir, name: 'bob', vaultId, scope, rootPublicKey: root.rootPublicKey, trust, identity: identityFor(bob, trust) })
    const a1 = await a.call('create', { payload: { value: 'from-alice' } })
    await b.call('ingest', a1)
    const b1 = await b.call('create', { payload: { value: 'from-bob' } })
    await a.call('ingest', b1)
    const [snapshotA, snapshotB] = await Promise.all([a.call('snapshot'), b.call('snapshot')])
    assert.equal(snapshotA.records.length, 2)
    assert.equal(snapshotB.records.length, 2)
    assert.equal(snapshotA.heads.length, 2)
    assert.equal(snapshotB.heads.length, 2)
    await assert.rejects(a.call('ingest', b1), { code: 'REPLAY_REJECTED' })

    const demotion = new DeviceRosterManager({ root, vaultId, scope })
    demotion.roster = trust.roster
    demotion.history.push(...trust.rosterHistory)
    demotion.ledgerEntries.push(...trust.ledgerEntries)
    demotion.ledgerHead = trust.ledgerHead
    demotion.publish([
      { device: alice, deviceGeneration: 1, role: 'writer' },
      { device: bob, deviceGeneration: 1, role: 'reader' },
    ], { rosterEpoch: 2, revocationCounter: 1, notAfter: Date.now() + 86_400_000 })
    const nextTrust = demotion.trustBundle()
    await b.call('adoptTrust', { trust: nextTrust })
    await assert.rejects(b.call('create', { payload: { value: 'forbidden-after-demotion' } }), { code: 'DEVICE_READ_ONLY' })
    await b.close()
    const restarted = startChild(dir, 'bob', identityFor(bob, nextTrust), nextTrust, root.rootPublicKey)
    await restarted.call('init', { directory: dir, name: 'bob', vaultId, scope, rootPublicKey: root.rootPublicKey, trust: nextTrust, identity: identityFor(bob, nextTrust) })
    const restored = await restarted.call('snapshot')
    assert.equal(restored.records.length, 2)
    assert.equal(restored.mode, 'read-only')
    assert.equal(restored.devices.find(device => device.deviceId === 'device:bob').canWrite, false)
    await restarted.close()
    await a.close()
  } finally {
    for (const child of [a.child, b.child]) if (child.connected) child.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})
