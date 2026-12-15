import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createModelRouter, createProviderRegistry } from '../src/context/model-router.ts'
import { createRouteGrantAuthority, verifyRpcPrincipal } from '../src/context/authorization.ts'
import { createContextRpcHandler } from '../src/context/rpc-service.js'

const destination = Object.freeze({ kind: 'provider', canonical_uri: 'https://api.example.com/v1/answer', account: 'account-1', project: 'project-1', region: 'region-1' })

async function principal() {
  return verifyRpcPrincipal({ verifier: () => ({
    issuer: 'test-issuer', subject: 'alice', deviceId: 'device-1', audience: 'agentos-context',
    sessionId: 'session-1', scopeIds: ['local:/a'], externalScopeIds: [], capabilities: ['rpc:write', 'route:answer/judge'],
  }) })
}

async function harness() {
  const db = new DatabaseSync(':memory:')
  const authority = createRouteGrantAuthority({ database: db, now: () => 1000, nonce: () => 'nonce-test' })
  const registry = createProviderRegistry()
  const router = createModelRouter({ registry, authority, now: () => 1000 })
  const verified = await principal()
  const local = router.registerProvider({
    id: 'local', kind: 'local', label: 'Local model', capabilities: ['llm', 'embedding'],
    destination: { kind: 'local', canonical_uri: '', account: '', project: '', region: '' },
    models: [{ id: 'local-v1', version: '1.0.0', versionPinned: true, capabilities: ['llm', 'embedding'] }],
    healthCheck: async () => ({ status: 'healthy', version: '1.0.0', latencyMs: 2 }),
  })
  const remote = router.registerProvider({
    id: 'remote', kind: 'self-hosted', label: 'Remote model', capabilities: ['llm'],
    destination,
    models: [{ id: 'model-v1', version: '2026.01', versionPinned: true, capabilities: ['llm'] }],
    healthCheck: async () => ({ status: 'healthy', version: '2026.01', latencyMs: 4 }),
  })
  await router.registerPolicy({
    policyId: 'policy-1', issuer: verified.issuer, subject: verified.subject, deviceId: verified.deviceId, audience: verified.audience,
    action: 'agentos-context.answer.judge', purposes: ['evaluation'], dataClasses: ['personal_content'], destinations: [destination],
    provider: 'remote', models: ['model-v1'], retention: 'zero-retention', notAfter: 100_000,
    budgets: { callCount: 5, tokenCount: 100, costMicros: 100, networkBytes: 100_000 }, revocationSequence: 1,
  })
  return { db, authority, registry, router, verified, local, remote }
}

test('local and remote providers route by capability and exact pinned model', async () => {
  const f = await harness()
  const local = await f.router.route({ providerId: 'local', modelId: 'local-v1', capability: 'embedding', principal: f.verified, payload: { query: 'local' } })
  assert.equal(local.provider.kind, 'local')
  assert.equal(local.grant, undefined)
  assert.equal(local.health.status, 'healthy')
  const remote = await f.router.route({ providerId: 'remote', modelId: 'model-v1', capability: 'llm', policyId: 'policy-1', principal: f.verified, payload: { scopeId: 'local:/a', question: 'q', answer: 'a' } })
  assert.equal(remote.provider.kind, 'self-hosted')
  assert.equal(remote.grant.provider, 'remote')
  assert.equal(remote.grant.model, 'model-v1')
  assert.equal(remote.grant.payload_digest.length, 71)
})

test('unversioned models and unsupported capabilities fail closed', async () => {
  const f = await harness()
  f.router.registerProvider({
    id: 'saas', kind: 'saas', capabilities: ['llm'], destination,
    models: [{ id: 'saas-latest', version: 'latest', versionPinned: false, capabilities: ['llm'] }],
  })
  await assert.rejects(f.router.route({ providerId: 'saas', modelId: 'saas-latest', capability: 'llm', principal: f.verified, payload: {} }), { code: 'MODEL_VERSION_UNPINNED' })
  await assert.rejects(f.router.route({ providerId: 'remote', modelId: 'model-v1', capability: 'ocr', principal: f.verified, payload: {} }), { code: 'MODEL_CAPABILITY_FORBIDDEN' })
})

test('health failures stop strict routing without implicit fallback', async () => {
  const f = await harness()
  f.router.registerProvider({
    id: 'offline', kind: 'custom', capabilities: ['llm'], destination,
    models: [{ id: 'offline-v1', version: '1', versionPinned: true, capabilities: ['llm'] }],
    healthCheck: async () => ({ status: 'offline', error: 'UNAVAILABLE' }),
  })
  await assert.rejects(f.router.route({ providerId: 'offline', modelId: 'offline-v1', capability: 'llm', principal: f.verified, payload: {} }), { code: 'MODEL_PROVIDER_OFFLINE' })
})

test('route destination and policy dimensions cannot be expanded', async () => {
  const f = await harness()
  await assert.rejects(f.router.route({
    providerId: 'remote', modelId: 'model-v1', capability: 'llm', policyId: 'policy-1', principal: f.verified,
    payload: { scopeId: 'local:/a', question: 'q', answer: 'a' },
    destination: { ...destination, canonical_uri: 'https://other.example.com/v1/answer' },
  }), { code: 'ROUTE_DESTINATION_FORBIDDEN' })
})

test('shadow is separate from production routing and provider DTO has no secrets', async () => {
  const f = await harness()
  const shadow = await f.router.shadow('remote', { synthetic: true })
  assert.equal(shadow.status, 'not-configured')
  const text = JSON.stringify(f.router.listModels())
  assert.equal(text.includes('apiKey'), false)
  assert.equal(text.includes('privateKey'), false)
  assert.equal(text.includes('secret'), false)
})

test('models RPC exposes provider DTOs and retires providers through the real handler', async () => {
  const f = await harness()
  const handler = createContextRpcHandler({
    service: {}, modelRouter: f.router,
    authenticator: () => ({ issuer: 'test-issuer', subject: 'alice', deviceId: 'device-1', audience: 'agentos-context', sessionId: 'session-1', scopeIds: ['local:/a'], externalScopeIds: [], capabilities: ['rpc:read', 'rpc:write'] }),
  })
  const listed = await handler('models', {}, new AbortController().signal)
  assert.ok(listed.items.some(item => item.providerId === 'local' && item.id === 'local-v1'))
  assert.ok(listed.providers.some(item => item.kind === 'self-hosted'))
  assert.equal(JSON.stringify(listed).includes('apiKey'), false)
  f.router.registerProvider({ id: 'rpc-retire', kind: 'custom', capabilities: ['llm'], destination, models: [{ id: 'rpc-retire-v1', version: '1', versionPinned: true, capabilities: ['llm'] }] })
  const retired = await handler('models/retire', { id: 'rpc-retire', reason: 'test' }, new AbortController().signal)
  assert.equal(retired.item.status, 'retired')
  await assert.rejects(f.router.route({ providerId: 'rpc-retire', modelId: 'rpc-retire-v1', capability: 'llm', principal: f.verified, payload: {} }), { code: 'MODEL_PROVIDER_RETIRED' })
})

test('provider retirement freezes new routes and runs cleanup without destination switching', async () => {
  const f = await harness()
  let cleaned = false
  f.router.registerProvider({
    id: 'retiring', kind: 'custom', capabilities: ['llm'], destination,
    models: [{ id: 'retiring-v1', version: '1', versionPinned: true, capabilities: ['llm'] }],
    onRetire: async () => { cleaned = true; return { grants: 0, credentials: 0, indexes: 0 } },
  })
  const retired = await f.router.retireProvider('retiring', { reason: 'test-retire' })
  assert.equal(retired.status, 'retired')
  assert.equal(retired.retirement.state, 'retired')
  assert.equal(cleaned, true)
  await assert.rejects(f.router.route({ providerId: 'retiring', modelId: 'retiring-v1', capability: 'llm', principal: f.verified, payload: {} }), { code: 'MODEL_PROVIDER_RETIRED' })
})
