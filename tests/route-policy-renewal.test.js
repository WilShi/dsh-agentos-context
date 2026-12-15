import test from 'node:test'
import assert from 'node:assert/strict'
import { openSqlite } from '../src/context/sqlite.js'
import { createRouteGrantAuthority } from '../src/context/authorization.ts'

const base = {
  policyId: 'gateway-test', issuer: 'issuer', subject: 'subject', deviceId: 'device', audience: 'agentos-context',
  action: 'agentos-context.answer.evaluate', purposes: ['evaluation'], dataClasses: ['personal_content'],
  destinations: [{ kind: 'provider', canonical_uri: 'https://example.com', account: '', project: '', region: '' }],
  provider: 'gateway', models: ['model-a'], retention: 'provider-default',
  budgets: { callCount: 10, tokenCount: 1000, costMicros: 1000, networkBytes: 1000 },
}

test('renewPolicy is idempotent across restarts and refreshes expiry without rotating unchanged dimensions', () => {
  const db = openSqlite(':memory:')
  const first = createRouteGrantAuthority({ database: db, now: () => 1000 })
  first.registerPolicy({ ...base, notAfter: 2000, revocationSequence: 1 })
  const second = createRouteGrantAuthority({ database: db, now: () => 2000 })
  const renewed = second.renewPolicy({ ...base, notAfter: 3000, revocationSequence: 1 })
  assert.equal(renewed.revocation_sequence, 1)
  assert.equal(renewed.not_after, 3000)
  assert.equal(second.getPolicy('gateway-test').not_after, 3000)
  assert.throws(() => second.registerPolicy({ ...base, notAfter: 4000, revocationSequence: 1 }), { code: 'ROUTE_POLICY_FORBIDDEN' })
  assert.throws(() => second.renewPolicy({ ...base, models: ['model-b'], notAfter: 4000, revocationSequence: 1 }), { code: 'ROUTE_POLICY_FORBIDDEN' })
  const changed = second.renewPolicy({ ...base, models: ['model-b'], notAfter: 4000, revocationSequence: 2 })
  assert.equal(changed.revocation_sequence, 2)
  assert.equal(changed.models[0], 'model-b')
  db.close()
})
