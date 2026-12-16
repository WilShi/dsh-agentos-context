import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, existsSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SourceRegistry, openSourceDatabase } from '../src/context/sources/index.ts'
import { classifyPathCollision } from '../src/context/filesystem-policy.ts'
import { pathsRepresentSameTarget, detectVolumeCaseSensitivity } from '../src/context/file-access-policy.ts'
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
    assert.equal(classifyPathCollision('é', 'é', { caseSensitive: false }), 'distinct')
    assert.equal(classifyPathCollision('é', 'é', { caseSensitive: false, unicodeInsensitive: true }), 'unicode-alias')
    const nfc = path.join(home, 'Café.md'), nfd = path.join(home, 'Cafe\u0301.md')
    assert.equal(pathsRepresentSameTarget(nfc, nfd, { caseSensitive: false }), false)
    assert.equal(pathsRepresentSameTarget(nfc, nfd, { caseSensitive: false, unicodeInsensitive: true }), true)
    const broker = new DirectoryGrantBroker({ homeDirectory: home, caseSensitive: true, picker: async () => ({ paths: [lower] }) })
    await assert.rejects(broker.pick({ scopeId: 'local', directoryIds: ['documents'] }), { code: 'NATIVE_GRANT_REQUIRED' })
    const foldingBroker = new DirectoryGrantBroker({ homeDirectory: home, caseSensitive: false, picker: async () => ({ paths: [lower] }) })
    const ticket = await foldingBroker.pick({ scopeId: 'local', directoryIds: ['documents'] })
    assert.ok(ticket.ticketId)
  } finally { db.close(); rmSync(home, { recursive: true, force: true }) }
})

test('volume case-sensitivity probe relies on filesystem identity evidence and fails closed when unknown', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-volume-probe-'))
  try {
    const probe = path.join(dir, 'Probe'); mkdirSync(probe)
    const expected = !existsSync(path.join(dir, 'probe'))
    assert.equal(detectVolumeCaseSensitivity(probe), expected)
    assert.equal(detectVolumeCaseSensitivity(path.join(dir, 'missing-directory')), undefined)
    assert.equal(detectVolumeCaseSensitivity(path.join(dir, '项目')), undefined)
    // A swapped-case symlink can only exist on a case-sensitive volume; on case-insensitive
    // volumes the two names collide. Verify the symlink guard where the filesystem allows it.
    if (detectVolumeCaseSensitivity(probe) === true) {
      const linkDir = path.join(dir, 'Link'); mkdirSync(linkDir)
      symlinkSync(linkDir, path.join(dir, 'link'))
      assert.equal(detectVolumeCaseSensitivity(linkDir), undefined, 'a swapped-case symlink is not volume-semantics proof')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
