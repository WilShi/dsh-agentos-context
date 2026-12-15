import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import net from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { generateDeviceKeyPair, generateRootKeyPair } from '../src/context/e2ee.ts'
import { DeviceRosterManager } from '../src/context/multi-device/roster.ts'
import { createRecoveryChallenge } from '../src/context/multi-device/index.ts'

const childPath = path.resolve('tests/fixtures/md-tcp-child.mjs')
const vaultId = 'vault:tcp-recovery', scope = 'local:tcp-recovery'
function startChild() {
  const child = fork(childPath, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  let sequence = 0
  const pending = new Map(), events = new Map()
  child.on('message', message => {
    if (message.event) { const list = events.get(message.recordId) ?? []; events.set(message.recordId, [...list, message]); return }
    const entry = pending.get(message.id); if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code }))
    else entry.resolve(message.value)
  })
  function call(type, payload = {}) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('child timeout: ' + type)) }, 15000)
      pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value) }, reject: error => { clearTimeout(timer); reject(error) } })
      child.send({ id, type, ...payload })
    })
  }
  async function waitEvent(recordId, eventName) {
    const existing = events.get(recordId) ?? [], found = existing.find(event => event.event === eventName)
    if (found) return found
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('event timeout: ' + eventName)), 15000)
      const listener = message => {
        if (message.recordId !== recordId || message.event !== eventName) return
        clearTimeout(timer); child.off('message', listener); resolve(message)
      }
      child.on('message', listener)
    })
  }
  return { child, call, waitEvent, close: () => call('close') }
}
function identityFor(device, trust, generation = 1, previousRoster = null) {
  return { vaultId, device, deviceGeneration: generation, roster: trust.roster.roster, previousDeviceGeneration: previousRoster ? generation - 1 : null, previousRoster, ...(previousRoster ? { expectedNonce: 'recovery:bob-gen2' } : {}) }
}

test('new device generation recovers read-only, rejoins real TCP sync, restarts and rejects revocation', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-md-recovery-tcp-'))
  const sockets = new Set()
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.on('data', data => { for (const peer of sockets) if (peer !== socket) peer.write(data) })
    socket.on('close', () => sockets.delete(socket)); socket.on('error', () => sockets.delete(socket))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const root = generateRootKeyPair(), alice = generateDeviceKeyPair('device:tcp-alice'), bob = generateDeviceKeyPair('device:tcp-bob')
  const manager = new DeviceRosterManager({ root, vaultId, scope })
  manager.publish([{ device: alice, deviceGeneration: 1, role: 'writer' }, { device: bob, deviceGeneration: 1, role: 'writer' }], { notAfter: Date.now() + 86_400_000 })
  const trustV1 = manager.trustBundle()
  const a = startChild(), b = startChild(), recovered = startChild(), restarted = startChild()
  try {
    await a.call('init', { directory: dir, name: 'alice', vaultId, scope, rootPublicKey: root.rootPublicKey, rootPrivateKey: root.rootPrivateKey, trust: trustV1, identity: identityFor(alice, trustV1) })
    await b.call('init', { directory: dir, name: 'bob', vaultId, scope, rootPublicKey: root.rootPublicKey, rootPrivateKey: root.rootPrivateKey, trust: trustV1, identity: identityFor(bob, trustV1) })
    await a.call('connect', { port }); await b.call('connect', { port })
    const first = await a.call('create', { payload: { value: 'from-alice' } })
    await b.waitEvent(first.recordId, 'ingested')
    const second = await b.call('create', { payload: { value: 'from-bob' } })
    await a.waitEvent(second.recordId, 'ingested')
    assert.equal((await a.call('snapshot')).records.length, 2)

    const recoveredBob = generateDeviceKeyPair('device:tcp-bob')
    const trustV2 = await a.call('publish', { devices: [{ device: alice, deviceGeneration: 1, role: 'writer' }, { device: recoveredBob, deviceGeneration: 2, role: 'writer' }] })
    const recoveredIdentity = identityFor(recoveredBob, trustV2, 2, trustV1.roster.roster)
    await recovered.call('init', { directory: dir, name: 'bob-recovered', vaultId, scope, rootPublicKey: root.rootPublicKey, rootPrivateKey: root.rootPrivateKey, trust: trustV2, identity: recoveredIdentity })
    assert.equal((await recovered.call('snapshot')).mode, 'read-only')
    await assert.rejects(recovered.call('create', { payload: { value: 'premature' } }), { code: 'RECOVERY_READ_ONLY' })
    const authentication = { challenge: createRecoveryChallenge({ root, vaultId, deviceId: 'device:tcp-bob', newDeviceGeneration: 2, issuedAt: Date.now(), ttlMs: 60_000, nonce: 'recovery:bob-gen2' }), deviceId: 'device:tcp-bob', deviceGeneration: 2 }
    const bundle = await a.call('recoveryBundle', { authentication })
    await assert.rejects(a.call('recoveryBundle', { authentication }), { code: 'CHALLENGE_REPLAY' })
    const unlocked = await recovered.call('unlockRecovery', { bundle, authentication })
    assert.equal(unlocked.verified, true)
    assert.equal((await recovered.call('snapshot')).mode, 'ready')
    assert.equal((await recovered.call('snapshot')).records.length, 2)
    await assert.rejects(recovered.call('unlockRecovery', { bundle, authentication }), { code: 'CHALLENGE_REPLAY' })

    await recovered.call('connect', { port })
    const third = await recovered.call('create', { payload: { value: 'from-recovered-bob' } })
    await a.waitEvent(third.recordId, 'ingested')
    assert.equal((await a.call('snapshot')).records.length, 3)
    await recovered.close()
    await restarted.call('init', { directory: dir, name: 'bob-recovered', vaultId, scope, rootPublicKey: root.rootPublicKey, rootPrivateKey: root.rootPrivateKey, trust: trustV2, identity: recoveredIdentity })
    assert.equal((await restarted.call('snapshot')).mode, 'ready')
    await restarted.call('connect', { port })
    const fourth = await restarted.call('create', { payload: { value: 'after-recovery-restart' } })
    assert.equal(fourth.head.sequence, 2)
    await a.waitEvent(fourth.recordId, 'ingested')
    await assert.rejects(restarted.call('unlockRecovery', { bundle, authentication }), { code: 'RECOVERY_NOT_REQUIRED' })

    const revokedTrust = await a.call('revoke', { deviceId: 'device:tcp-bob' })
    await restarted.call('adoptTrust', { trust: revokedTrust })
    assert.equal((await restarted.call('snapshot')).mode, 'read-only')
    await assert.rejects(restarted.call('create', { payload: { value: 'revoked-write' } }), { code: 'DEVICE_NOT_ACTIVE' })
    await a.close(); await b.close(); await restarted.close()
    console.log(JSON.stringify({ ok: true, recoveryVerified: true, tcpRejoin: true, restartReady: true, replayRejected: true, revocationReadOnly: true }))
  } finally {
    for (const child of [a.child, b.child, recovered.child, restarted.child]) if (child.connected) child.kill()
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})
