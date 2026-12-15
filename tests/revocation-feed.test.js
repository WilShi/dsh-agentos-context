import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { openSqlite } from '../src/context/sqlite.js'
import { PersistentRevocationFeed } from '../src/context/revocation-feed.ts'

const NOW = 1_800_000_000_000
function keys() { const pair = generateKeyPairSync('ed25519'); return { publicKey: pair.publicKey.export({ format: 'jwk' }).x, privateKey: pair.privateKey.export({ format: 'jwk' }).d } }
function fixture() { const control = keys(); return { signer: { signerId: 'revocation-control', privateKey: control, publicKey: control.publicKey } } }

test('signed revocation feed installs, expires and preserves monotonic high water', async () => {
  const f = fixture(), db = openSqlite(':memory:'), feed = new PersistentRevocationFeed({ database: db, signer: f.signer, now: () => NOW })
  try {
    feed.issue({ kind: 'candidate', id: 'candidate:v1', reason: 'failed evaluation', notAfter: NOW + 10000 })
    feed.issue({ kind: 'provider', id: 'provider:old', reason: 'retired', notAfter: NOW + 20000 })
    assert.equal(feed.head().sequence, 2)
    assert.equal(feed.status('candidate:v1', NOW).candidate_revoked, true)
    assert.equal(feed.status('candidate:v1', NOW).fresh, true)
    assert.equal(feed.status('candidate:v1', NOW + 30000).fresh, false)
    assert.equal(feed.status('candidate:v1', NOW + 30000).candidate_revoked, false)
    const targetDb = openSqlite(':memory:'), target = new PersistentRevocationFeed({ database: targetDb, signer: f.signer, now: () => NOW + 1000 })
    target.install(feed.list())
    assert.equal(target.head().sequence, 2)
    assert.equal(target.status('candidate:v1', NOW + 1000).candidate_revoked, true)
    await target.close()
    const restarted = new PersistentRevocationFeed({ database: targetDb, signer: f.signer, now: () => NOW + 1000 })
    assert.equal(restarted.head().sequence, 2)
    assert.throws(() => restarted.install(feed.list()), { code: 'REVOKE_ROLLBACK' })
    const third = feed.issue({ kind: 'candidate', id: 'candidate:v3', reason: 'bad proof', notAfter: NOW + 30000 })
    const wrongPrevious = { ...third, previous_digest: 'sha256:' + '0'.repeat(64) }
    assert.throws(() => restarted.install([wrongPrevious]), { code: 'REVOKE_CHAIN_INVALID' })
    const badSignature = { ...third, signature: third.signature.slice(0, -2) + 'xx' }
    assert.throws(() => restarted.install([badSignature]), { code: 'REVOKE_SIGNATURE_INVALID' })
    restarted.install([third])
    assert.equal(restarted.head().sequence, 3)
    const gap = { ...third, sequence: 5, previous_digest: third.digest }
    assert.throws(() => restarted.install([gap]), { code: 'REVOKE_CHAIN_GAP' })
    await restarted.close(); await targetDb.close()
  } finally { await feed.close(); db.close() }
})

test('revocation feed rejects an expired new record and does not report it as fresh', async () => {
  const f = fixture(), db = openSqlite(':memory:'), feed = new PersistentRevocationFeed({ database: db, signer: f.signer, now: () => NOW })
  try {
    assert.throws(() => feed.issue({ kind: 'candidate', id: 'candidate:expired', reason: 'expired', notAfter: NOW - 1 }), { code: 'REVOKE_EXPIRED' })
    assert.equal(feed.head().sequence, 0)
    assert.equal(feed.status('candidate:expired', NOW).candidate_revoked, false)
    assert.equal(feed.status('candidate:expired', NOW).fresh, false)
  } finally { await feed.close(); db.close() }
})
