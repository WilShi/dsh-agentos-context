import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SourceRegistry, SourceStateStore, FileFetcher, openSourceDatabase } from '../src/context/sources/index.ts'
import { isCloudPlaceholder, isOfflineVolumeError } from '../src/context/file-access-policy.ts'

function fixture(home) {
  const database = openSourceDatabase(':memory:')
  const registry = new SourceRegistry({ database, homeDirectory: home })
  const state = new SourceStateStore({ database })
  return { database, registry, state, fetcher: new FileFetcher({ registry, stateStore: state }) }
}

test('recommended grants are read-only, idempotent, revocable and persistent', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-home-grants-'))
  const dbPath = path.join(home, 'registry.db')
  mkdirSync(path.join(home, 'Documents')); mkdirSync(path.join(home, 'Desktop')); mkdirSync(path.join(home, '.ssh'))
  let registry = new SourceRegistry({ dbPath, homeDirectory: home })
  try {
    const recommendations = registry.recommendDirectories('local')
    assert.equal(recommendations.items.find(item => item.id === 'documents').selected, true)
    assert.equal(recommendations.items.find(item => item.id === 'desktop').selected, false)
    assert.equal(recommendations.allowCloudUpload, false)
    assert.ok(recommendations.excludedDefaults.includes('.ssh'))
    assert.throws(() => registry.register({ type: 'file', root: home, scope: 'local' }), { code: 'SENSITIVE_ROOT_FORBIDDEN' })
    assert.throws(() => registry.register({ type: 'file', root: path.join(home, '.ssh'), scope: 'local' }), { code: 'SENSITIVE_DIRECTORY_FORBIDDEN' })
    assert.throws(() => registry.register({ type: 'file', root: path.join(home, 'Documents'), scope: 'local', access: 'write' }), { code: 'WRITE_FORBIDDEN' })
    assert.throws(() => registry.register({ type: 'file', root: path.join(home, 'Documents'), scope: 'local', allowCloudUpload: true }), { code: 'CLOUD_UPLOAD_FORBIDDEN' })
    const granted = registry.grantRecommendedDirectory('local', 'documents')
    assert.equal(granted.mode, 'poll')
    assert.equal(granted.config.access, 'read-only')
    assert.equal(granted.config.allowCloudUpload, false)
    assert.equal(registry.grantRecommendedDirectory('local', 'documents').id, granted.id)
    assert.throws(() => registry.revokeDirectory(granted.id, 'other'), { code: 'SCOPE_FORBIDDEN' })
    assert.equal(registry.revokeDirectory(granted.id, 'local').source.status, 'revoked')
    registry.close()
    registry = new SourceRegistry({ dbPath, homeDirectory: home })
    assert.equal(registry.get(granted.id).status, 'revoked')
    const fresh = registry.grantRecommendedDirectory('local', 'documents')
    assert.notEqual(fresh.id, granted.id)
    assert.equal(fresh.status, 'active')
    assert.equal(fresh.mode, 'poll')
    assert.equal(registry.get(granted.id).status, 'revoked')
  } finally { registry.close(); rmSync(home, { recursive: true, force: true }) }
})

test('file collection excludes secrets and temporary files while including new and atomically renamed files', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-home-files-'))
  const root = path.join(home, 'Documents')
  mkdirSync(path.join(root, '.git'), { recursive: true }); mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true })
  const f = fixture(home)
  try {
    writeFileSync(path.join(root, 'safe.md'), 'safe one')
    writeFileSync(path.join(root, '.env'), 'synthetic placeholder')
    writeFileSync(path.join(root, '.git', 'config'), 'synthetic git metadata')
    writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'synthetic dependency')
    writeFileSync(path.join(root, 'note.tmp'), 'partial write')
    writeFileSync(path.join(root, 'report.pdf.partial'), 'partial download')
    writeFileSync(path.join(root, 'cloud.doc.icloud'), 'placeholder')
    const source = f.registry.register({ type: 'file', root, scope: 'local' })
    const first = await f.fetcher.fetch(source.id)
    assert.deepEqual(first.items.map(item => item.name), ['safe.md'])
    assert.throws(() => f.registry.assertPath(source.id, path.join(root, '.env')), { code: 'SENSITIVE_PATH_EXCLUDED' })
    assert.throws(() => f.registry.assertPath(source.id, path.join(root, 'note.tmp')), { code: 'INCOMPLETE_FILE' })
    writeFileSync(path.join(root, 'new.md'), 'new after startup')
    const second = await f.fetcher.fetch(source.id)
    assert.deepEqual(second.items.map(item => item.name), ['new.md'])
    renameSync(path.join(root, 'safe.md'), path.join(root, 'renamed.md'))
    const third = await f.fetcher.fetch(source.id)
    assert.ok(third.items.some(item => item.name === 'renamed.md'))
    assert.ok(third.items.some(item => item.uri.endsWith('/safe.md') && item.deleted === true))
    const sensitive = f.registry.register({ type: 'file', root, scope: 'local', includeSensitive: true })
    const allowed = await f.fetcher.fetch(sensitive.id)
    assert.ok(allowed.items.some(item => item.name === '.env'))
  } finally { f.database.close(); rmSync(home, { recursive: true, force: true }) }
})

test('cloud placeholders, offline volumes, symlink escapes, root moves and mid-run revocation fail closed', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-home-boundary-'))
  const root = path.join(home, 'Documents'), outside = path.join(home, 'outside')
  mkdirSync(root); mkdirSync(outside)
  const f = fixture(home)
  try {
    assert.equal(isCloudPlaceholder(path.join(home, 'Dropbox', 'report.pdf'), { size: 100, blocks: 0 }), true)
    assert.equal(isCloudPlaceholder(path.join(root, 'report.pdf'), { size: 100, blocks: 0 }), false)
    assert.equal(isCloudPlaceholder(path.join(home, 'Dropbox', 'empty.pdf'), { size: 0, blocks: 0 }), false)
    assert.equal(isOfflineVolumeError({ code: 'ENODEV' }), true)
    assert.equal(isOfflineVolumeError({ code: 'ENOENT' }), false)
    writeFileSync(path.join(outside, 'private.txt'), 'synthetic outside')
    symlinkSync(outside, path.join(root, 'escape'), 'dir')
    const source = f.registry.register({ type: 'file', root, scope: 'local' })
    assert.throws(() => f.registry.assertPath(source.id, path.join(root, 'escape')), { code: 'PATH_FORBIDDEN' })
    renameSync(root, root + '-moved')
    await assert.rejects(f.fetcher.fetch(source.id), { code: 'SOURCE_OFFLINE' })
    renameSync(root + '-moved', root)
    for (const name of ['a.md', 'b.md', 'c.md']) writeFileSync(path.join(root, name), name)
    const originalAssert = f.registry.assertPath.bind(f.registry)
    f.registry.assertPath = (sourceId, candidate) => {
      const authorized = originalAssert(sourceId, candidate)
      if (candidate.endsWith('b.md')) f.registry.revokeDirectory(sourceId, 'local')
      return authorized
    }
    await assert.rejects(f.fetcher.fetch(source.id), { code: 'SOURCE_REVOKED' })
    assert.equal(f.registry.get(source.id).status, 'revoked')
  } finally { f.database.close(); rmSync(home, { recursive: true, force: true }) }
})
