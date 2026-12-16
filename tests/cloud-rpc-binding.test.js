import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalHost } from '../desktop/local-host.mjs'
import { openSqlite } from '../src/context/sqlite.js'
import { createRouteGrantAuthority } from '../src/context/authorization.ts'
import { SourceRegistry } from '../src/context/sources/index.ts'

async function listen(server) { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return 'http://127.0.0.1:' + server.address().port }
function options(dir, base, home) { return { dataDir: dir, homeDirectory: home, directoryPicker: async ({ directoryIds }) => ({ paths: directoryIds.map(id => path.join(home, id === 'documents' ? 'Documents' : id === 'desktop' ? 'Desktop' : 'Downloads')), bookmarks: null }), credentials: { resolve: async () => ({ value: 'test-key' }), describe: async () => ({ configured: true }) }, config: { embeddingBaseUrl: base, distillBaseUrl: base, embeddingProvider: 'off', embeddingModel: 'test-model', distillModel: 'test-model', answerModel: 'test-model', apiKeyEnv: 'TEST_KEY', allowRemoteModels: true, sourceAutoStart: false, enableKnowledge: false } } }
async function grantSource(host, directoryId = 'documents') { const ticket = await host.pickDirectories({ scopeId: 'local:desktop', directoryIds: [directoryId] }); const result = await host.rpc('sources/grant-directory', { scopeId: 'local:desktop', grantTicket: ticket.ticketId }); assert.equal(result.ok, true); return result.value.items[0] }

test('RPC cloud grant binds verified owner, route dimensions and restart-safe reauthorization', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-cloud-rpc-binding-')), home = path.join(dir, 'home')
  mkdirSync(path.join(home, 'Documents'), { recursive: true })
  mkdirSync(path.join(home, 'Desktop'), { recursive: true })
  const server = http.createServer((req, res) => { res.end('{}') })
  let host
  try {
    const base = await listen(server)
    host = await createLocalHost(options(dir, base, home))
    const source = await grantSource(host), destination = { kind: 'loopback', canonical_uri: base + '/', account: '', project: '', region: '' }
    const granted = await host.rpc('sources/grant-cloud', { sourceId: source.id, scopeId: 'local:desktop', content: 'synthetic cloud text', destination, model: 'test-model' })
    assert.equal(granted.ok, true)
    const db = openSqlite(path.join(dir, 'context.db'))
    const policy = db.get('SELECT policy_json FROM ctx_rpc_route_policies WHERE policy_id=?', 'source-embedding:' + source.id)
    const parsed = JSON.parse(policy.policy_json)
    assert.equal(parsed.issuer, 'dsh-connection-owner')
    assert.equal(parsed.subject, 'owner')
    assert.equal(parsed.device_id, 'host-connection')
    assert.equal(parsed.audience, 'agentos-context')
    assert.equal(parsed.provider, 'gateway')
    assert.deepEqual(parsed.models, ['test-model'])
    assert.equal(parsed.destinations[0].canonical_uri, destination.canonical_uri)
    assert.equal(parsed.purposes.includes('tuning'), true)
    assert.ok(db.get('SELECT principal_digest FROM source_cloud_grants WHERE source_id=?', source.id).principal_digest.startsWith('principal:'))
    db.close()

    const second = await grantSource(host, 'desktop')
    const badDestination = await host.rpc('sources/grant-cloud', { sourceId: second.id, scopeId: 'local:desktop', content: 'forbidden route', destination: { kind: 'internet', canonical_uri: 'https://evil.example/v1', account: '', project: '', region: '' }, model: 'test-model' })
    assert.equal(badDestination.ok, false)
    const badProvider = await host.rpc('sources/grant-cloud', { sourceId: second.id, scopeId: 'local:desktop', content: 'forbidden provider', destination, providerId: 'evil', model: 'test-model' })
    assert.equal(badProvider.ok, false)
    const badModel = await host.rpc('sources/grant-cloud', { sourceId: second.id, scopeId: 'local:desktop', content: 'forbidden model', destination, model: 'other-model' })
    assert.equal(badModel.ok, false)
    const spoofed = await host.rpc('sources/grant-cloud', { sourceId: second.id, scopeId: 'local:desktop', content: 'forged identity', destination, model: 'test-model', principal: { issuer: 'attacker' } })
    assert.equal(spoofed.ok, false)
    const dbAfter = openSqlite(path.join(dir, 'context.db'))
    assert.equal(dbAfter.get('SELECT COUNT(*) AS count FROM source_cloud_grants WHERE source_id=?', second.id).count, 0)

    const authority = createRouteGrantAuthority({ database: dbAfter })
    const restarted = new SourceRegistry({ database: dbAfter, homeDirectory: home, cloudAuthority: authority })
    await assert.rejects(restarted.authorizeCloudEmbedding({ sourceId: source.id, scopeId: 'local:desktop', content: 'synthetic cloud text', providerModel: 'test-model', providerBaseUrl: base }))
    const reauthorized = await restarted.grantCloudProcessing({ sourceId: source.id, scopeId: 'local:desktop', content: 'synthetic cloud text', destination, model: 'test-model' })
    assert.ok(reauthorized.grant.grant_id)
    const consumed = await restarted.consumeCloudEmbedding({ sourceId: source.id, scopeId: 'local:desktop', content: 'synthetic cloud text', providerModel: 'test-model', providerBaseUrl: base })
    assert.equal(consumed.verified, true)
    dbAfter.close()
  } finally { await host?.close(); await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }) }
})
