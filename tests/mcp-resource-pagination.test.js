import test from 'node:test'
import assert from 'node:assert/strict'
import { createLocalHarnessAdapter } from '../src/adapters/runtime.ts'

const compareUri = (a, b) => a < b ? -1 : a > b ? 1 : 0
const resourceUri = (kind, scopeId, id) => 'agentos://' + kind + '/' + encodeURIComponent(scopeId) + '/' + encodeURIComponent(id)
async function collect(adapter, limit) {
  const resources = []
  let cursor, pages = 0
  do {
    const page = await adapter.resources_list({ limit, ...(cursor ? { cursor } : {}) })
    resources.push(...page.resources.map(item => item.uri))
    cursor = page.nextCursor
    pages++
    assert.ok(pages < 5000)
  } while (cursor)
  return { resources, pages }
}

test('resource snapshots enumerate every memory and document exactly once with adversarial URI ordering', async () => {
  const runtime = createLocalHarnessAdapter({ dbPath: ':memory:', knowledgeDbPath: ':memory:', defaultScopeId: 'local', authorizedScopeIds: ['local', 'other'], harness: 'pagination-test' })
  try {
    const expected = ['agentos://runtime', 'agentos://health', 'agentos://scopes']
    const special = ['A', 'a', 'B', 'b', '-', '_', '0', '00', '01', '%', '雪']
    for (let index = 0; index < 1001 + special.length; index++) {
      const scopeId = index % 2 ? 'other' : 'local'
      const id = index < 1001 ? 'mem-' + String(index).padStart(4, '0') : 'mem-' + special[index - 1001]
      runtime.service.store.importLegacy({ scopeId, id, content: 'safe memory ' + id, timestamp: index + 1, metadata: { origin: 'document' } })
      expected.push(resourceUri('memory', scopeId, id))
    }
    for (let index = 0; index < 501; index++) {
      const scopeId = index % 2 ? 'other' : 'local'
      const uploaded = await runtime.knowledge.uploadDocument({ scopeId, userId: scopeId, filename: 'doc-' + index + '.md', mimeType: 'text/markdown', content: 'safe document ' + index, metadata: { origin: 'document' } })
      expected.push(resourceUri('knowledge', scopeId, uploaded.documentId))
    }
    expected.sort(compareUri)
    const full = await collect(runtime.adapter, 100)
    assert.deepEqual(full.resources, expected)
    for (const size of [1, 2, 3, 5]) {
      const paged = await collect(runtime.adapter, size)
      assert.deepEqual(paged.resources, expected, 'page size ' + size)
      assert.equal(new Set(paged.resources).size, expected.length)
    }
    const localOnly = runtime.adapter.forClient({ clientId: 'local-only', authorizedScopeIds: ['local'] })
    const localResources = await collect(localOnly, 100)
    assert.equal(localResources.resources.some(uri => uri.includes('/other/')), false)
    const otherOnly = runtime.adapter.forClient({ clientId: 'other-only', authorizedScopeIds: ['other'] })
    const first = await localOnly.resources_list({ limit: 1 })
    assert.ok(first.nextCursor)
    await assert.rejects(otherOnly.resources_list({ cursor: first.nextCursor, limit: 1 }), { code: 'INVALID_CURSOR' })
  } finally { await runtime.close() }
})
