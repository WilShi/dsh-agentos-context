import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openSqlite } from '../src/context/sqlite.js'
import { EvidenceStore } from '../src/context/evidence-store.ts'
import { SourceRegistry } from '../src/context/sources/index.ts'
import { createLocalRevocationLedger } from '../src/context/revocation-ledger.ts'

test('EvidenceStore tombstones enter the local revocation ledger with continuous coverage', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-ledger-evidence-'))
  const db = openSqlite(':memory:')
  const registry = new SourceRegistry({ database: db, now: () => 1000 })
  const source = registry.register({ type: 'file', root: dir, scope: 'local:ledger' })
  const evidence = new EvidenceStore({ database: db, registry, now: () => 1000 })
  try {
    evidence.putRevision({ sourceId: source.id, scope: 'local:ledger', uri: 'document:test', raw: 'synthetic', parsedText: 'synthetic', mimeType: 'text/plain', metadata: {}, knownAt: 1000 })
    evidence.tombstone({ sourceId: source.id, scope: 'local:ledger', uri: 'document:test', reason: 'ledger test', knownAt: 1000 })
    const ledger = createLocalRevocationLedger(db)
    assert.equal(ledger.entries.length, 1)
    assert.equal(ledger.entries[0].sequence, 1)
    assert.equal(ledger.entries[0].record.op, 'evidence.tombstone')
    assert.equal(ledger.entries[0].record.scopeId, 'local:ledger')
    assert.equal(ledger.tombstoneHighWaterMark, 1)
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})
