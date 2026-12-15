import test from 'node:test'
import assert from 'node:assert/strict'
import { openSqlite } from '../src/context/sqlite.js'
import { createLocalWriter, createWriterCoordinator } from '../src/context/local-writer.js'

test('shared coordinator permits alternating writers to catch up to the latest epoch', async () => {
  const db = openSqlite(':memory:')
  db.exec('CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY) STRICT')
  const coordinator = createWriterCoordinator()
  const writerA = createLocalWriter({ database: db, coordinator, writerId: 'writer:A', incarnationId: 'incarnation:A', commands: { 'test.write': ({ payload }) => { db.run('INSERT INTO events(id) VALUES (?)', payload.id); return payload } } })
  const writerB = createLocalWriter({ database: db, coordinator, writerId: 'writer:B', incarnationId: 'incarnation:B', commands: { 'test.write': ({ payload }) => { db.run('INSERT INTO events(id) VALUES (?)', payload.id); return payload } } })
  try {
    writerA.enqueueSync({ type: 'test.write', payload: { id: 'a1' } })
    writerB.enqueueSync({ type: 'test.write', payload: { id: 'b1' } })
    writerA.enqueueSync({ type: 'test.write', payload: { id: 'a2' } })
    writerB.enqueueSync({ type: 'test.write', payload: { id: 'b2' } })
    assert.deepEqual(db.all('SELECT id FROM events ORDER BY id').map(row => row.id), ['a1', 'a2', 'b1', 'b2'])
  } finally {
    await writerA.close()
    await writerB.close()
    await coordinator.close()
    db.close()
  }
})
