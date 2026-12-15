import { createLocalWriter } from '../../src/context/local-writer.js'
import { openSqlite } from '../../src/context/sqlite.js'
import { PersistentMultiDeviceStore } from '../../src/context/multi-device-store.ts'
import { createMultiDeviceService } from '../../src/context/multi-device-service.ts'

let service, writer, db
const send = message => { if (process.send) process.send(message) }
const reply = (id, value) => send({ id, value })
const fail = (id, error) => send({ id, error: { code: error?.code ?? 'ERROR', message: error?.message ?? String(error) } })

process.on('message', async message => {
  const { id, type } = message
  try {
    if (type === 'init') {
      const { directory, name, vaultId, scope, rootPublicKey, trust, identity } = message
      db = openSqlite(directory + '/' + name + '.sqlite')
      writer = createLocalWriter({ database: db, writerId: 'writer:' + name, incarnationId: 'inc:' + name + ':' + process.pid, commands: {} })
      const store = new PersistentMultiDeviceStore({ database: db, localWriter: writer, vaultId, rootPublicKey })
      store.saveTrust(trust)
      service = createMultiDeviceService({ store, root: { rootPublicKey, rootPrivateKey: null }, identity, vaultId, scope })
      reply(id, { ok: true })
      return
    }
    if (type === 'create') {
      const pair = service.createSyncRecordAndHead(message.payload)
      service.append(pair.record, pair.head)
      reply(id, pair)
      return
    }
    if (type === 'ingest') {
      const result = service.ingest({ records: [message.record], heads: [message.head], mode: 'incremental' })
      reply(id, result)
      return
    }
    if (type === 'adoptTrust') { reply(id, service.adoptTrust(message.trust)); return }
    if (type === 'snapshot') {
      reply(id, { mode: service.mode, records: service.listRecords(), heads: service.listHeads(), devices: service.listDevices(), cursor: service.getCursor() })
      return
    }
    if (type === 'close') {
      await service.close()
      await writer.close()
      db.close()
      reply(id, { ok: true })
      process.exit(0)
      return
    }
    throw new Error('UNKNOWN_MESSAGE')
  } catch (error) { fail(id, error) }
})
