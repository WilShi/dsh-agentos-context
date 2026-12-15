import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  createRouteGrantAuthority,
  createRpcEffectManifest,
  verifyRpcPrincipal,
} from '../src/context/authorization.ts'
import {
  createRpcAuthorizationAdapter,
  withRouteEventId,
  withRouteEventLlm,
} from '../src/context/rpc-authorization-adapter.ts'
import { createContextRpcHandler } from '../src/context/rpc-service.js'

const destination = Object.freeze({ kind: 'provider', canonical_uri: 'https://api.example.com/v1/answer', account: 'account-1', project: 'project-1', region: 'region-1' })

async function principal() {
  return verifyRpcPrincipal({ verifier: () => ({
    issuer: 'test-issuer', subject: 'alice', deviceId: 'device-1', audience: 'agentos-context',
    sessionId: 'session-1', scopeIds: ['local:/a'], externalScopeIds: [], capabilities: ['rpc:write', 'route:answer/judge'],
  }) })
}

function manifest(principalValue, payload) {
  return createRpcEffectManifest({ principal: principalValue, endpoint: 'answer/judge', payload, destination })
}

async function harness(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-rpc-production-'))
  const dbPath = path.join(dir, 'synthetic.db')
  const db = new DatabaseSync(dbPath)
  const clock = { now: 1_000 }
  const authority = createRouteGrantAuthority({ database: db, now: () => clock.now, nonce: () => 'nonce-' + Math.random() })
  const adapter = createRpcAuthorizationAdapter({ database: db, authority, now: () => clock.now })
  const verified = await principal()
  await authority.registerPolicy({
    policyId: 'policy-1', issuer: verified.issuer, subject: verified.subject, deviceId: verified.deviceId, audience: verified.audience,
    action: 'agentos-context.answer.judge', purposes: ['evaluation'], dataClasses: ['personal_content'], destinations: [destination],
    provider: 'test-provider', models: ['model-v1'], retention: 'zero-retention', notAfter: 100_000,
    budgets: { callCount: 20, tokenCount: 1_000, costMicros: 1_000, networkBytes: 1_000_000 }, revocationSequence: 1,
  })
  const payload = { scopeId: 'local:/a', question: 'q', expectedAnswer: 'a', answer: 'a' }
  const grant = await authority.issueGrant({ policyId: 'policy-1', principal: verified, payload, manifest: manifest(verified, payload), destination, provider: 'test-provider', model: 'model-v1' })
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, db, authority, adapter, verified, payload, grant }
}

test('production reservation settles async success once and rejects grant replay', async t => {
  const f = await harness(t)
  const calls = []
  const result = await f.adapter.execute({
    grant: f.grant, principal: f.verified, payload: f.payload, manifest: manifest(f.verified, f.payload), endpoint: 'answer/judge',
    execute: async ({ eventId }) => { calls.push(eventId); return { correct: true } },
  })
  assert.deepEqual(result, { correct: true })
  assert.equal(calls.length, 1)
  const event = f.adapter.listEvents()[0]
  assert.equal(event.state, 'succeeded')
  assert.equal(event.cursor, 1)
  assert.equal(event.outboxStatus, 'completed')
  await assert.rejects(f.adapter.execute({
    grant: f.grant, principal: f.verified, payload: f.payload, manifest: manifest(f.verified, f.payload), endpoint: 'answer/judge',
    execute: async () => { calls.push('replay'); },
  }), { code: 'ROUTE_GRANT_REPLAY' })
  assert.equal(calls.length, 1)
})

test('unknown network outcome enters reconciliation and never retries the provider', async t => {
  const f = await harness(t)
  let calls = 0
  await assert.rejects(f.adapter.execute({
    grant: f.grant, principal: f.verified, payload: f.payload, manifest: manifest(f.verified, f.payload), endpoint: 'answer/judge',
    execute: async () => { calls++; throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) },
  }), error => error.code === 'ROUTE_OUTCOME_UNKNOWN' && typeof error.eventId === 'string')
  const pending = f.adapter.listEvents()[0]
  assert.equal(pending.state, 'reconcile_required')
  assert.equal(pending.cursor, 0)
  assert.equal(pending.outboxStatus, 'pending')
  const noProof = await f.adapter.recover()
  assert.equal(noProof[0].state, 'reconcile_required')
  const recovered = await f.adapter.recover(async () => ({ outcome: 'succeeded', result: { reconciled: true } }))
  assert.equal(recovered[0].state, 'succeeded')
  assert.equal(calls, 1)
})

test('terminal provider failure is recorded without reopening the grant', async t => {
  const f = await harness(t)
  await assert.rejects(f.adapter.execute({
    grant: f.grant, principal: f.verified, payload: f.payload, manifest: manifest(f.verified, f.payload), endpoint: 'answer/judge',
    execute: async () => { throw Object.assign(new Error('bad request'), { code: 'INVALID_INPUT' }) },
  }), { code: 'INVALID_INPUT' })
  const event = f.adapter.listEvents()[0]
  assert.equal(event.state, 'failed')
  assert.equal(event.cursor, 1)
  assert.equal(event.outboxStatus, 'completed')
})

test('host LLM wrapper adds route idempotency only inside an event context', async () => {
  const seen = []
  const llm = { async *stream(options) { seen.push(options); yield { type: 'text', text: 'ok' } } }
  const wrapped = withRouteEventLlm(llm)
  await withRouteEventId('event:host-1', async () => { for await (const _ of wrapped.stream({ model: 'm' })) {} })
  for await (const _ of wrapped.stream({ model: 'm' })) {}
  assert.equal(seen[0].routeEventId, 'event:host-1')
  assert.equal(seen[0].requestId, 'event:host-1')
  assert.equal(seen[0].idempotencyKey, 'event:host-1')
  assert.equal(seen[1].routeEventId, undefined)
})

test('RPC handler forwards raw payload and the same route event id to the provider', async t => {
  const f = await harness(t)
  const seen = []
  const handler = createContextRpcHandler({
    service: {},
    answerer: {
      async judge(input) {
        seen.push(input)
        return { correct: true, supported: true, citationSupported: true, unsupportedClaims: [], explanation: 'ok', model: 'model-v1' }
      },
    },
    authenticator: () => ({
      issuer: 'test-issuer', subject: 'alice', deviceId: 'device-1', audience: 'agentos-context', sessionId: 'session-1',
      scopeIds: ['local:/a'], externalScopeIds: [], capabilities: ['rpc:write', 'route:answer/judge'],
    }),
    routeDestination: () => destination,
    authorization: f.adapter,
  })
  const result = await handler('answer/judge', { ...f.payload, expectedAnswer: 'a', routeGrant: f.grant }, new AbortController().signal)
  assert.equal(result.correct, true)
  assert.equal(seen.length, 1)
  assert.equal(typeof seen[0].routeEventId, 'string')
  const event = f.adapter.listEvents()[0]
  assert.equal(seen[0].routeEventId, event.eventId)
  assert.equal(event.state, 'succeeded')
})
