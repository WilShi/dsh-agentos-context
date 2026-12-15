import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SourceRegistry, openSourceDatabase } from '../src/context/sources/index.ts'
import { classifyPathCollision } from '../src/context/filesystem-policy.ts'
import { pathsRepresentSameTarget } from '../src/context/file-access-policy.ts'
import { DirectoryGrantBroker } from '../desktop/directory-grants.mjs'

test('authorization deduplication fails closed on sensitive volumes and only merges aliases explicitly', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-volume-semantics-'))
  const upper = path.join(home, 'Documents'), lower = path.join(home, 'documents')
  mkdirSync(upper)
  const other = path.join(home, 'OtherDocuments'); mkdirSync(other)
  const db = openSourceDatabase(':memory:'), registry = new SourceRegistry({ database: db, homeDirectory: home, caseSensitive: true })
  try {
    const first = registry.grantRecommendedDirectory('local', 'documents')
    const second = registry.register({ type: 'file', root: other, scope: 'local' })
    assert.notEqual(first.id, second.id)
    assert.equal(pathsRepresentSameTarget(upper, lower, { caseSensitive: true }), false)
    assert.equal(pathsRepresentSameTarget(upper, lower, { caseSensitive: false }), true)
    assert.equal(classifyPathCollision('A', 'a', { caseSensitive: true }), 'distinct')
    assert.equal(classifyPathCollision('é', 'é', { caseSensitive: true }), 'distinct')
    assert.equal(classifyPathCollision('A', 'a', { caseSensitive: false }), 'case-alias')
    const broker = new DirectoryGrantBroker({ homeDirectory: home, caseSensitive: true, picker: async () => ({ paths: [lower] }) })
    await assert.rejects(broker.pick({ scopeId: 'local', directoryIds: ['documents'] }), { code: 'NATIVE_GRANT_REQUIRED' })
  } finally { db.close(); rmSync(home, { recursive: true, force: true }) }
})
