import test from 'node:test'
import assert from 'node:assert/strict'
import { createContextStore } from '../src/context/store.js'
import { createLocalRevocationLedger } from '../src/context/revocation-ledger.ts'

test('legacy context stores without evidence tables still produce a backup ledger', () => {
  const store = createContextStore({ dbPath: ':memory:' })
  try {
    const saved = store.saveMemory({ scopeId: 'local:legacy', content: 'legacy tombstone', kind: 'fact' })
    store.retireMemory({ scopeId: 'local:legacy', id: saved.id, expectedRevision: saved.revision, reason: 'legacy test' })
    const ledger = createLocalRevocationLedger(store.localWriter.database)
    assert.equal(ledger.entries.length, 1)
    assert.equal(ledger.entries[0].record.op, 'memory.retire')
  } finally { store.close() }
})
