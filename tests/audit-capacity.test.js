import test from 'node:test'
import assert from 'node:assert/strict'
import { openSqlite } from '../src/context/sqlite.js'
import { AuditCapacityController } from '../src/context/storage-policy.ts'

test('audit capacity is persistent, fail-closed and legal-hold aware without pruning immutable history', async () => {
  const db = openSqlite(':memory:')
  const audit = new AuditCapacityController({ database: db, maxBytes: 100, maxEvents: 4, softFraction: 0.5 })
  try {
    assert.equal(audit.record({ class: 'memory', bytes: 40, at: 1 }).degraded, 'normal')
    assert.equal(audit.record({ class: 'memory', bytes: 20, at: 2 }).degraded, 'soft-cap')
    assert.throws(() => audit.record({ class: 'decision', bytes: 50, at: 3 }), { code: 'AUDIT_CAPACITY_EXHAUSTED' })
    assert.equal(audit.snapshot().eventCount, 2)
    audit.setLegalHold(true)
    assert.equal(audit.record({ class: 'revocation', bytes: 1, at: 4 }).degraded, 'legal-hold-retain')
    assert.throws(() => audit.record({ class: 'memory', bytes: 50, at: 5 }), { code: 'AUDIT_LEGAL_HOLD' })
    assert.equal(audit.planPrune().every(id => id.startsWith('audit:')), true)
    assert.throws(() => audit.prune(audit.planPrune()), { code: 'AUDIT_LEGAL_HOLD' })
    await audit.close()
    const restarted = new AuditCapacityController({ database: db, maxBytes: 100, maxEvents: 4, softFraction: 0.5 })
    assert.equal(restarted.legalHold(), true)
    restarted.setLegalHold(false)
    const candidates = restarted.planPrune()
    assert.equal(candidates.length > 0, true)
    const pruned = restarted.prune(candidates)
    assert.equal(pruned.deleted > 0, true)
    assert.equal(restarted.planPrune().length, 0)
    restarted.record({ class: 'release', bytes: 1, at: 6 })
    assert.equal(restarted.planPrune().length, 0)
    await restarted.close()
  } finally { db.close() }
})

test('audit class quotas and event hard caps reject side effects', async () => {
  const db = openSqlite(':memory:')
  const audit = new AuditCapacityController({ database: db, maxBytes: 1000, maxEvents: 2, classQuotas: { memory: 10 } })
  try {
    assert.throws(() => audit.record({ class: 'memory', bytes: 11 }), { code: 'AUDIT_CLASS_QUOTA_EXCEEDED' })
    assert.equal(audit.snapshot().eventCount, 0)
    audit.record({ class: 'evidence', bytes: 1 })
    audit.record({ class: 'evidence', bytes: 1 })
    assert.throws(() => audit.record({ class: 'evidence', bytes: 1 }), { code: 'AUDIT_CAPACITY_EXHAUSTED' })
    assert.equal(audit.snapshot().eventCount, 2)
  } finally { await audit.close(); db.close() }
})
