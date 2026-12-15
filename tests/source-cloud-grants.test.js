import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SourceRegistry, openSourceDatabase } from '../src/context/sources/index.ts'
import { createRouteGrantAuthority, normalizedPayloadDigest } from '../src/context/authorization.ts'

test('cloud embedding grants bind source, scope, destination, model and exact content digest', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-cloud-grant-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const db = openSourceDatabase(':memory:')
  const authority = createRouteGrantAuthority({ database: db, now: () => 1000 })
  const registry = new SourceRegistry({ database: db, homeDirectory: home, cloudAuthority: authority })
  const source = registry.register({ type: 'file', root, scope: 'local' })
  const destination = { kind: 'internet', canonical_uri: 'https://embedding.example/v1/embeddings', account: 'acct', project: 'project', region: 'test' }
  const content = 'synthetic cloud embedding content'
  try {
    const granted = await registry.grantCloudProcessing({ sourceId: source.id, scopeId: 'local', content, destination, model: 'text-embedding-test', notAfter: 2000 })
    assert.equal(granted.source.config.processingPolicy, 'remote-authorized')
    assert.equal(granted.grant.contentDigest, normalizedPayloadDigest({ sourceId: source.id, scopeId: 'local', content }))
    assert.equal('cloudGrantNonce' in granted.source.config, false)
    await assert.rejects(registry.consumeCloudEmbedding({ sourceId: source.id, scopeId: 'local', content, providerModel: 'other-model', providerBaseUrl: destination.canonical_uri }), { code: 'ROUTE_POLICY_FORBIDDEN' })
    await assert.rejects(registry.consumeCloudEmbedding({ sourceId: source.id, scopeId: 'other', content, providerModel: 'text-embedding-test', providerBaseUrl: destination.canonical_uri }), { code: 'SCOPE_FORBIDDEN' })
    await assert.rejects(registry.grantCloudProcessing({ sourceId: source.id, scopeId: 'local', content: 'x'.repeat(4 * 1024 * 1024 + 1), destination, model: 'text-embedding-test' }), { code: 'INVALID_INPUT' })
    await assert.rejects(registry.consumeCloudEmbedding({ sourceId: source.id, scopeId: 'local', content, providerModel: 'text-embedding-test', providerBaseUrl: 'https://other.example/v1' }), { code: 'ROUTE_DESTINATION_MISMATCH' })
    const consumed = await registry.consumeCloudEmbedding({ sourceId: source.id, scopeId: 'local', content, providerModel: 'text-embedding-test', providerBaseUrl: destination.canonical_uri })
    assert.equal(consumed.verified, true)
    assert.ok(consumed.grantId)
    await assert.rejects(registry.consumeCloudEmbedding({ sourceId: source.id, scopeId: 'local', content, providerModel: 'text-embedding-test', providerBaseUrl: destination.canonical_uri }), { code: 'ROUTE_GRANT_REPLAY' })
    await assert.rejects(registry.consumeCloudEmbedding({ sourceId: source.id, scopeId: 'local', content: 'different', providerModel: 'text-embedding-test', providerBaseUrl: destination.canonical_uri }), { code: 'ROUTE_PAYLOAD_MISMATCH' })
    await assert.rejects(registry.grantCloudProcessing({ sourceId: source.id, scopeId: 'local', content, destination: { kind: 'local', canonical_uri: '' }, model: 'text-embedding-test' }), { code: 'ROUTE_DESTINATION_FORBIDDEN' })
    await registry.grantCloudProcessing({ sourceId: source.id, scopeId: 'local', content, destination, model: 'text-embedding-test', notAfter: 2000 })
    const capability = await registry.authorizeCloudEmbedding({ sourceId: source.id, scopeId: 'local', content, providerModel: 'text-embedding-test', providerBaseUrl: destination.canonical_uri })
    const provider = { getModelName: () => 'text-embedding-test', describe: async () => ({ baseUrl: destination.canonical_uri }) }
    await assert.rejects(capability.consume({ content: 'different', provider }), { code: 'ROUTE_PAYLOAD_MISMATCH' })
    const consumedCapability = await capability.consume({ content, provider })
    assert.equal(consumedCapability.verified, true)
    await assert.rejects(capability.consume({ content, provider }), { code: 'ROUTE_GRANT_REPLAY' })
    registry.revoke(source.id, 'cloud authorization revoked')
    await assert.rejects(registry.consumeCloudEmbedding({ sourceId: source.id, scopeId: 'local', content, providerModel: 'text-embedding-test', providerBaseUrl: destination.canonical_uri }), { code: 'SOURCE_REVOKED' })
  } finally { db.close(); rmSync(home, { recursive: true, force: true }) }
})
