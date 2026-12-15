import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import {
  AuthorizationError,
  createRpcEffectManifest,
  createRouteGrantAuthority,
  normalizedPayloadDigest,
  safeAuthorizationError,
  toLegacyOcAuthorizationError,
  verifyRpcPrincipal,
} from '../src/context/authorization.ts'
import { createRpcScopePolicy } from '../src/context/scope-policy.js'
import { createContextRpcHandler } from '../src/context/rpc-service.js'
import { createContextRpcRoute } from '../src/context/rpc-route.ts'

const destination = Object.freeze({
  kind: 'provider', canonical_uri: 'https://api.example.com/v1/answer',
  account: 'account-1', project: 'project-1', region: 'region-1',
})
const otherDestination = Object.freeze({ ...destination, canonical_uri: 'https://other.example.com/v1/answer' })

async function principal(overrides = {}) {
  return verifyRpcPrincipal({
    verifier: () => ({
      issuer: 'test-issuer', subject: 'alice', deviceId: 'device-1', audience: 'agentos-context',
      sessionId: 'session-1', scopeIds: ['local:/a'], externalScopeIds: [],
      capabilities: ['rpc:read', 'rpc:write', 'route:answer/judge'], ...overrides,
    }),
  })
}

function manifest(principalValue, payload = { scopeId: 'local:/a', question: 'q', answer: 'a' }, target = destination) {
  return createRpcEffectManifest({ principal: principalValue, endpoint: 'answer/judge', payload, destination: target })
}

function harness(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-rpc-authorization-'))
  const dbPath = path.join(dir, 'synthetic.db')
  const db = new DatabaseSync(dbPath)
  const clock = { now: 1_000 }
  let nonceSequence = 0
  db.exec('PRAGMA busy_timeout=5000; CREATE TABLE synthetic_mutations(id TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;')
  const authority = createRouteGrantAuthority({ database: db, now: () => clock.now, nonce: () => 'nonce-' + (++nonceSequence) })
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, dbPath, db, clock, authority, nonceSequence: () => nonceSequence }
}

async function policy(authority, principalValue, overrides = {}) {
  const value = {
    policyId: 'policy-1', issuer: principalValue.issuer, subject: principalValue.subject,
    deviceId: principalValue.deviceId, audience: principalValue.audience,
    action: 'agentos-context.answer.judge', purposes: ['evaluation'], dataClasses: ['personal_content'],
    destinations: [destination], provider: 'test-provider', models: ['model-v1'], retention: 'zero-retention',
    notAfter: 100_000, budgets: { callCount: 20, tokenCount: 1_000, costMicros: 1_000, networkBytes: 1_000_000 },
    revocationSequence: 1, ...overrides,
  }
  return authority.registerPolicy(value)
}

async function issued(authority, principalValue, payload, overrides = {}) {
  return authority.issueGrant({
    policyId: overrides.policyId ?? 'policy-1', principal: principalValue, payload,
    manifest: manifest(principalValue, payload, overrides.destination ?? destination),
    destination: overrides.destination ?? destination, provider: 'test-provider', model: 'model-v1',
    notAfter: overrides.notAfter, nonce: overrides.nonce,
  })
}

test('principal branding rejects self-asserted identity and effect/v1 contains the complete actual tuple', async () => {
  const verified = await principal()
  const payload = { scopeId: 'local:/a', question: 'question', requestId: 'volatile-1' }
  const value = createRpcEffectManifest({ principal: verified, endpoint: 'answer/judge', payload, destination })
  assert.equal(value.schema_version, 'effect/v1')
  assert.match(value.manifest_hash, /^sha256:[0-9a-f]{64}$/)
  assert.equal(value.effects.length, 1)
  const effect = value.effects[0]
  assert.deepEqual({
    tool: effect.tool, target: effect.target_class, targetScope: effect.target_scope,
    operation: effect.operation, dataClass: effect.data_class, purpose: effect.purpose,
    reversibility: effect.reversibility, destination: effect.destination, externalEffect: effect.external_effect,
  }, {
    tool: 'agentos-context.answer.judge', target: 'provider', targetScope: 'local_authoritative',
    operation: 'execute', dataClass: 'personal_content', purpose: 'evaluation',
    reversibility: 'reversible', destination, externalEffect: 'network_write',
  })
  assert.equal(effect.resource.call_count, 1)
  assert.ok(effect.resource.network_bytes > 0)
  assert.equal(value.dynamic_edges[0].resolution, 'resolved')
  assert.equal(value.dynamic_edges[0].effect_tuple_hash.length, 71)
  assert.throws(() => createRpcEffectManifest({
    principal: { verified: true, issuer: 'attacker', subject: 'attacker' }, endpoint: 'answer/judge', payload, destination,
  }), { code: 'PRINCIPAL_UNVERIFIED' })
  assert.equal(
    normalizedPayloadDigest(payload),
    normalizedPayloadDigest({ ...payload, requestId: 'volatile-2', timestamp: 123 }),
    'explicit volatile transport fields do not force reapproval',
  )
  assert.notEqual(normalizedPayloadDigest(payload), normalizedPayloadDigest({ ...payload, question: 'changed' }))
})

test('unknown or caller-injected effects fail closed before service execution', async () => {
  const verified = await principal()
  assert.throws(() => createRpcEffectManifest({ principal: verified, endpoint: 'unknown/rpc', payload: {} }), { code: 'UNKNOWN_EFFECT' })
  assert.throws(() => createRpcEffectManifest({
    principal: verified, endpoint: 'memory/save', payload: { scopeId: 'local:/a', content: 'x' },
    registry: { 'memory/save': { targetClass: 'memory', operation: 'create', dataClass: 'personal_content', purpose: 'production', reversibility: 'compensable', externalEffect: 'mystery' } },
  }), { code: 'UNKNOWN_EFFECT' })
  let calls = 0
  const handler = createContextRpcHandler({
    service: { saveMemory: () => { calls++; return { id: 'm' } } },
    authenticator: () => ({ issuer: 'test-issuer', subject: 'alice', deviceId: 'device-1', audience: 'agentos-context', sessionId: 'session-1', scopeIds: ['local:/a'], capabilities: ['rpc:write'] }),
    effectRegistry: {},
  })
  await assert.rejects(handler('memory/save', { scopeId: 'local:/a', content: 'x' }, new AbortController().signal), { code: 'UNKNOWN_EFFECT' })
  assert.equal(calls, 0)
})

test('RPC ignores payload authority, denies cross/global scope and unauthorized writes', async () => {
  const verified = await principal({ capabilities: ['rpc:read'] })
  const scopePolicy = createRpcScopePolicy({ config: {} })
  assert.equal(scopePolicy.allows('local:/a', { principal: verified }), true)
  assert.equal(scopePolicy.allows('local:/b', { principal: verified }), false)
  assert.equal(scopePolicy.allows('dsh-default', { principal: verified }), false)
  assert.equal(scopePolicy.allows('external:tenant', { principal: verified }), false)
  const global = await principal({ capabilities: ['rpc:read', 'scope:global'], scopeIds: [] })
  assert.equal(scopePolicy.allows('dsh-default', { principal: global }), true)
  const external = await principal({ capabilities: ['rpc:read', 'scope:external'], scopeIds: [], externalScopeIds: ['external:tenant'] })
  assert.equal(scopePolicy.allows('external:tenant', { principal: external }), true)
  assert.equal(scopePolicy.allows('external:other', { principal: external }), false)

  let calls = 0
  const service = {
    saveMemory: () => { calls++; return { id: 'm' } },
    search: async () => { calls++; return [] },
  }
  const handler = createContextRpcHandler({
    service,
    authenticator: () => ({ issuer: 'test-issuer', subject: 'alice', deviceId: 'device-1', audience: 'agentos-context', sessionId: 'session-1', scopeIds: ['local:/a'], capabilities: ['rpc:read'] }),
  })
  const signal = new AbortController().signal
  await assert.rejects(handler('memory/search', { scopeId: 'local:/b', query: 'q' }, signal), { code: 'SCOPE_FORBIDDEN' })
  await assert.rejects(handler('memory/search', { scopeId: 'global', query: 'q' }, signal), { code: 'SCOPE_FORBIDDEN' })
  await assert.rejects(handler('memory/save', { scopeId: 'local:/a', content: 'x' }, signal), { code: 'WRITE_FORBIDDEN' })
  await assert.rejects(handler('memory/save', { scopeId: 'local:/a', content: 'x', userId: 'admin' }, signal), { code: 'INVALID_INPUT' })
  await assert.rejects(handler('memory/save', { scopeId: 'local:/a', content: 'x', authorizedScopeIds: ['global'] }, signal), { code: 'INVALID_INPUT' })
  assert.equal(calls, 0)
})

test('authorized write emits a write manifest before the unchanged service writer boundary', async () => {
  let origin, audited
  const handler = createContextRpcHandler({
    service: { saveMemory: (_input, source) => { origin = source; return { id: 'm' } } },
    authenticator: () => ({ issuer: 'test-issuer', subject: 'alice', deviceId: 'device-1', audience: 'agentos-context', sessionId: 'session-1', scopeIds: ['local:/a'], capabilities: ['rpc:write'] }),
    onEffectManifest: value => { audited = value.manifest },
  })
  const result = await handler('memory/save', { scopeId: 'local:/a', content: 'x' }, new AbortController().signal)
  assert.equal(result.item.id, 'm')
  assert.equal(origin.actorRole, 'human')
  assert.equal(audited.effects[0].operation, 'create')
  assert.equal(audited.effects[0].external_effect, 'none')
})

test('HTTP transport without verified principal cannot impersonate a local caller or lease', async () => {
  let calls = 0
  const domain = createContextRpcHandler({ service: { saveMemory: () => { calls++; return { id: 'm' } } } })
  const route = createContextRpcRoute('memory/save', async (endpoint, payload, signal, context) => {
    try { return { ok: true, value: await domain(endpoint, payload, signal, context) } }
    catch (error) { return { ok: false, error: safeAuthorizationError(error) } }
  })
  const request = new Request('http://localhost/api/agentos-context/v1/memory/save', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r', method: 'agentos-context/v1/memory/save', payload: { scopeId: 'local:/a', content: 'x' } }),
  })
  const response = await route.fetch(request)
  const body = await response.json()
  assert.equal(body.result.ok, false)
  assert.equal(body.result.error.code, 'UNAUTHENTICATED')
  assert.equal(body.result.error.details.category, 'authentication')
  assert.equal(calls, 0)
})

test('DSH owner verifier maps an authenticated exact route to the real service', async () => {
  let calls = 0
  const domain = createContextRpcHandler({ service: { saveMemory: () => { calls++; return { id: 'm:verified' } } } })
  const route = createContextRpcRoute('memory/save', async (endpoint, payload, signal, context) => {
    try { return { ok: true, value: await domain(endpoint, payload, signal, context) } }
    catch (error) { return { ok: false, error: safeAuthorizationError(error) } }
  }, {
    requirePrincipal: true,
    principalVerifier: ({ payload }) => ({ issuer: 'dsh-connection-owner', subject: 'owner', deviceId: 'host-connection', audience: 'agentos-context', sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : 'owner', scopeIds: [], externalScopeIds: [], capabilities: ['rpc:*', 'scope:*'], notAfter: null }),
  })
  const request = new Request('http://localhost/api/agentos-context/v1/memory/save', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r', method: 'agentos-context/v1/memory/save', payload: { scopeId: 'local:default', content: 'x' } }),
  })
  const response = await route.fetch(request)
  const body = await response.json()
  assert.equal(body.result.ok, true)
  assert.equal(body.result.value.item.id, 'm:verified')
  assert.equal(calls, 1)
})

test('RouteGrant consumption commits mutation, audit and outbox exactly once', async t => {
  const f = harness(t), verified = await principal()
  await policy(f.authority, verified)
  const payload = { scopeId: 'local:/a', question: 'private-question', answer: 'a' }
  const grant = await issued(f.authority, verified, payload)
  assert.equal(grant.payload_digest, normalizedPayloadDigest(payload))
  assert.equal(grant.purpose, 'evaluation')
  assert.deepEqual(grant.destination, destination)
  assert.equal(grant.retention, 'zero-retention')
  assert.equal(grant.revocation_sequence, 1)
  const receipt = f.authority.consume({
    grant, principal: verified, payload, manifest: manifest(verified, payload), now: 1_001,
    mutation: () => { f.db.prepare('INSERT INTO synthetic_mutations(id,value) VALUES (?,?)').run('one', 'committed'); return { id: 'one' } },
  })
  assert.deepEqual(receipt.result, { id: 'one' })
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM synthetic_mutations').get().n, 1)
  assert.equal(f.authority.listOutbox().length, 1)
  assert.equal(f.db.prepare("SELECT state FROM ctx_rpc_route_grants WHERE nonce=?").get(grant.nonce).state, 'consumed')
  assert.throws(() => f.authority.consume({ grant, principal: verified, payload, manifest: manifest(verified, payload), mutation: () => assert.fail('replay mutation') }), { code: 'ROUTE_GRANT_REPLAY' })
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM synthetic_mutations').get().n, 1)
  const successAudit = f.authority.listAudit().find(row => row.kind === 'RouteGrantConsumed')
  assert.ok(successAudit)
  assert.equal(successAudit.payload_digest, grant.payload_digest)
  assert.ok(!JSON.stringify(successAudit).includes('private-question'), 'audit contains digests, never payload text')
})

test('two real database connections racing one nonce have one winner and one replay', async t => {
  const f = harness(t), verified = await principal()
  await policy(f.authority, verified)
  const payload = { scopeId: 'local:/a', question: 'race', answer: 'a' }
  const grant = await issued(f.authority, verified, payload)
  const effect = manifest(verified, payload)
  const authorizationUrl = pathToFileURL(path.resolve('src/context/authorization.ts')).href
  const workerSource = `
    const { parentPort, workerData } = require('node:worker_threads')
    const { DatabaseSync } = require('node:sqlite')
    ;(async () => {
      const db = new DatabaseSync(workerData.dbPath)
      db.exec('PRAGMA busy_timeout=5000')
      const auth = await import(workerData.authorizationUrl)
      const principal = await auth.verifyRpcPrincipal({ verifier: () => workerData.principal })
      const authority = auth.createRouteGrantAuthority({ database: db, now: () => 1001 })
      parentPort.postMessage('ready')
      parentPort.once('message', () => {
        try {
          authority.consume({ grant: workerData.grant, principal, payload: workerData.payload, manifest: workerData.manifest,
            mutation: () => { db.prepare('INSERT INTO synthetic_mutations(id,value) VALUES (?,?)').run(workerData.id, 'winner'); return workerData.id } })
          parentPort.postMessage({ ok: true })
        } catch (error) { parentPort.postMessage({ ok: false, code: error.code }) }
        db.close()
      })
    })().catch(error => parentPort.postMessage({ ok: false, code: error.code }))
  `
  const rawPrincipal = {
    issuer: verified.issuer, subject: verified.subject, deviceId: verified.deviceId, audience: verified.audience,
    sessionId: verified.sessionId, scopeIds: verified.scopeIds, externalScopeIds: [], capabilities: verified.capabilities,
  }
  const workers = [0, 1].map(index => new Worker(workerSource, { eval: true, workerData: {
    dbPath: f.dbPath, authorizationUrl, grant, payload, manifest: effect, principal: rawPrincipal, id: 'worker-' + index,
  } }))
  await Promise.all(workers.map(worker => new Promise((resolve, reject) => {
    const onMessage = value => { if (value === 'ready') { worker.off('message', onMessage); resolve() } }
    worker.on('message', onMessage); worker.once('error', reject)
  })))
  const results = Promise.all(workers.map(worker => new Promise((resolve, reject) => {
    worker.on('message', resolve); worker.once('error', reject)
  })))
  for (const worker of workers) worker.postMessage('go')
  const outcomes = await results
  await Promise.all(workers.map(worker => worker.terminate()))
  assert.equal(outcomes.filter(row => row.ok).length, 1)
  assert.equal(outcomes.filter(row => row.code === 'ROUTE_GRANT_REPLAY').length, 1)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM synthetic_mutations').get().n, 1)
  assert.equal(f.authority.listOutbox().length, 1)
})

test('Grant expiry, payload substitution and destination changes cannot execute', async t => {
  const f = harness(t), verified = await principal()
  await policy(f.authority, verified)
  const payload = { scopeId: 'local:/a', question: 'original', answer: 'a' }
  const grant = await issued(f.authority, verified, payload, { notAfter: 1_100 })
  assert.throws(() => f.authority.consume({
    grant, principal: verified, payload: { ...payload, question: 'substituted' },
    manifest: manifest(verified, { ...payload, question: 'substituted' }), mutation: () => assert.fail('payload substitution'),
  }), { code: 'ROUTE_PAYLOAD_MISMATCH' })
  assert.throws(() => f.authority.consume({
    grant, principal: verified, payload, manifest: manifest(verified, payload), destination: otherDestination,
    mutation: () => assert.fail('destination substitution'),
  }), { code: 'ROUTE_DESTINATION_FORBIDDEN' })
  assert.throws(() => f.authority.consume({
    grant: { ...grant, destination: otherDestination }, principal: verified, payload,
    manifest: manifest(verified, payload), mutation: () => assert.fail('grant substitution'),
  }), { code: 'ROUTE_GRANT_INVALID' })
  f.clock.now = 1_100
  assert.throws(() => f.authority.consume({ grant, principal: verified, payload, manifest: manifest(verified, payload), mutation: () => assert.fail('expired') }), { code: 'ROUTE_GRANT_EXPIRED' })
  assert.equal(f.authority.listOutbox().length, 0)
})

test('query changes receive fresh grants under the same policy without destination expansion', async t => {
  const f = harness(t), verified = await principal()
  await policy(f.authority, verified)
  const firstPayload = { scopeId: 'local:/a', question: 'first', answer: 'a' }
  const secondPayload = { ...firstPayload, question: 'second' }
  const first = await issued(f.authority, verified, firstPayload)
  const second = await issued(f.authority, verified, secondPayload)
  assert.notEqual(first.nonce, second.nonce)
  assert.notEqual(first.payload_digest, second.payload_digest)
  assert.deepEqual(second.destination, first.destination)
  await assert.rejects(issued(f.authority, verified, secondPayload, { destination: otherDestination, nonce: 'forbidden-destination' }), { code: 'ROUTE_DESTINATION_FORBIDDEN' })
  f.authority.consume({ grant: second, principal: verified, payload: secondPayload, manifest: manifest(verified, secondPayload), mutation: () => ({ ok: true }) })
  assert.equal(f.authority.listOutbox().length, 1)
})

test('revocation and replacement are monotonic and old grants cannot run', async t => {
  const f = harness(t), verified = await principal()
  await policy(f.authority, verified)
  const oldPayload = { scopeId: 'local:/a', question: 'old', answer: 'a' }
  const newPayload = { ...oldPayload, question: 'new' }
  const oldGrant = await issued(f.authority, verified, oldPayload)
  const replacement = await issued(f.authority, verified, newPayload)
  f.authority.revokeGrant(oldGrant.nonce, { replacedBy: replacement.nonce })
  assert.throws(() => f.authority.consume({ grant: oldGrant, principal: verified, payload: oldPayload, manifest: manifest(verified, oldPayload), mutation: () => assert.fail('replaced') }), { code: 'ROUTE_GRANT_REPLACED' })
  f.authority.consume({ grant: replacement, principal: verified, payload: newPayload, manifest: manifest(verified, newPayload), mutation: () => ({ replacement: true }) })
  const revoked = await issued(f.authority, verified, { ...oldPayload, question: 'revoked' })
  f.authority.revokePolicy('policy-1', 2)
  assert.throws(() => f.authority.consume({ grant: revoked, principal: verified, payload: { ...oldPayload, question: 'revoked' }, manifest: manifest(verified, { ...oldPayload, question: 'revoked' }), mutation: () => assert.fail('revoked') }), { code: 'ROUTE_GRANT_REVOKED' })
  assert.throws(() => f.authority.revokePolicy('policy-1', 1), { code: 'ROUTE_POLICY_FORBIDDEN' })
})

test('policy budget cannot be reserved or consumed beyond its remaining cap', async t => {
  const f = harness(t), verified = await principal()
  await policy(f.authority, verified, { budgets: { callCount: 1, tokenCount: 0, costMicros: 0, networkBytes: 1_000_000 } })
  const firstPayload = { scopeId: 'local:/a', question: 'one', answer: 'a' }
  const first = await issued(f.authority, verified, firstPayload)
  f.authority.consume({ grant: first, principal: verified, payload: firstPayload, manifest: manifest(verified, firstPayload), mutation: () => ({ ok: true }) })
  await assert.rejects(Promise.resolve().then(() => issued(f.authority, verified, { ...firstPayload, question: 'two' })), { code: 'ROUTE_BUDGET_EXCEEDED' })
})

test('mutation and outbox failures roll back consumption, domain rows, budget and success audit', async t => {
  const f = harness(t), verified = await principal()
  await policy(f.authority, verified)
  const firstPayload = { scopeId: 'local:/a', question: 'rollback', answer: 'a' }
  const first = await issued(f.authority, verified, firstPayload)
  assert.throws(() => f.authority.consume({
    grant: first, principal: verified, payload: firstPayload, manifest: manifest(verified, firstPayload),
    mutation: () => { f.db.prepare('INSERT INTO synthetic_mutations(id,value) VALUES (?,?)').run('rollback', 'no'); throw new Error('synthetic crash') },
  }), /synthetic crash/)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM synthetic_mutations').get().n, 0)
  assert.equal(f.authority.listOutbox().length, 0)
  assert.equal(f.db.prepare('SELECT state FROM ctx_rpc_route_grants WHERE nonce=?').get(first.nonce).state, 'issued')
  assert.equal(f.db.prepare('SELECT used_call_count FROM ctx_rpc_route_policies WHERE policy_id=?').get('policy-1').used_call_count, 0)
  assert.equal(f.authority.listAudit().filter(row => row.kind === 'RouteGrantConsumed').length, 0)
  assert.equal(f.authority.listAudit().filter(row => row.kind === 'RouteGrantConsumptionFailed').length, 1)

  f.authority.consume({ grant: first, principal: verified, payload: firstPayload, manifest: manifest(verified, firstPayload), mutation: () => ({ recovered: true }) })
  const secondPayload = { ...firstPayload, question: 'outbox rollback' }
  const second = await issued(f.authority, verified, secondPayload)
  assert.throws(() => f.authority.consume({
    grant: second, principal: verified, payload: secondPayload, manifest: manifest(verified, secondPayload),
    mutation: () => { f.db.prepare('INSERT INTO synthetic_mutations(id,value) VALUES (?,?)').run('outbox', 'no'); return { id: 'outbox' } },
    outbox: () => { throw new Error('outbox crash') },
  }), /outbox crash/)
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM synthetic_mutations WHERE id='outbox'").get().n, 0)
  assert.equal(f.db.prepare('SELECT state FROM ctx_rpc_route_grants WHERE nonce=?').get(second.nonce).state, 'issued')
  assert.equal(f.authority.listOutbox().length, 1)
})

test('authorization errors preserve Connection and legacy oc_* shapes without leaking details', async () => {
  const error = new AuthorizationError('ROUTE_GRANT_REPLAY', 'nonce')
  assert.deepEqual(safeAuthorizationError(error), {
    code: 'ROUTE_GRANT_REPLAY', message: '单次路由授权已消费，不能重放。',
    details: { causeCode: 'ROUTE_GRANT_REPLAY', category: 'replay', field: 'nonce' },
  })
  assert.deepEqual(toLegacyOcAuthorizationError(error), {
    ok: false, code: 'ROUTE_GRANT_REPLAY', message: '单次路由授权已消费，不能重放。', field: 'nonce',
  })
})
