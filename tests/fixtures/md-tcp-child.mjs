import net from 'node:net'
import { createLocalWriter } from '../../src/context/local-writer.js'
import { openSqlite } from '../../src/context/sqlite.js'
import { PersistentMultiDeviceStore } from '../../src/context/multi-device-store.ts'
import { createMultiDeviceService } from '../../src/context/multi-device-service.ts'

let service, writer, db, socket
const send = message => { if (process.send) process.send(message) }
const reply = (id, value) => send({ id, value })
const fail = (id, error) => send({ id, error: { code: error?.code ?? 'ERROR', message: error?.message ?? String(error) } })
let buffer = ''
function ingest(record, head) {
  try {
    const result = service.ingest({ records: [record], heads: [head], mode: 'incremental' })
    send({ event: 'ingested', recordId: record.eventId, result })
  } catch (error) { send({ event: 'ingest-error', recordId: record.eventId, code: error?.code ?? 'ERROR' }) }
}
process.on('message', async message => {
  const { id, type } = message
  try {
    if (type === 'init') {
      const { directory, name, vaultId, scope, rootPublicKey, trust, identity } = message
      db = openSqlite(directory + '/' + name + '.sqlite')
      writer = createLocalWriter({ database: db, writerId: 'writer:' + name, incarnationId: 'inc:' + name + ':' + process.pid, commands: {} })
      const store = new PersistentMultiDeviceStore({ database: db, localWriter: writer, vaultId, rootPublicKey })
      store.saveTrust(trust)
      service = createMultiDeviceService({ store, root: { rootPublicKey, rootPrivateKey: message.rootPrivateKey ?? null }, identity, vaultId, scope })
      reply(id, { ok: true }); return
    }
    if (type === 'connect') {
      await new Promise((resolve, reject) => {
        socket = net.createConnection({ host: '127.0.0.1', port: message.port }, resolve)
        socket.once('error', reject)
        socket.on('data', data => {
          buffer += data.toString('utf8')
          for (;;) {
            const newline = buffer.indexOf('\n')
            if (newline < 0) break
            const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1)
            if (!line) continue
            const packet = JSON.parse(line)
            if (packet.kind === 'sync') ingest(packet.record, packet.head)
          }
        })
      })
      reply(id, { ok: true }); return
    }
    if (type === 'create') {
      const pair = service.createSyncRecordAndHead(message.payload)
      service.append(pair.record, pair.head)
      socket.write(JSON.stringify({ kind: 'sync', record: pair.record, head: pair.head }) + '\n')
      reply(id, { recordId: pair.record.eventId, record: pair.record, head: pair.head }); return
    }
    if (type === 'publish') { reply(id, service.publish(message.devices, { notAfter: message.notAfter ?? Date.now() + 86_400_000 })); return }
    if (type === 'adoptTrust') { reply(id, service.adoptTrust(message.trust)); return }
    if (type === 'revoke') { reply(id, service.revokeDevice(message.deviceId)); return }
    if (type === 'recoveryBundle') { reply(id, service.createRecoveryBundle(message.authentication)); return }
    if (type === 'unlockRecovery') { reply(id, service.unlockRecovery(message.bundle, message.authentication)); return }
    if (type === 'snapshot') { reply(id, { mode: service.mode, recovery: service.recoveryStatus(), records: service.listRecords(), heads: service.listHeads(), cursor: service.getCursor() }); return }
    if (type === 'close') {
      socket?.end()
      await service.close(); await writer.close(); db.close()
      reply(id, { ok: true }); process.exit(0); return
    }
    throw new Error('UNKNOWN_MESSAGE')
  } catch (error) { fail(id, error) }
})
