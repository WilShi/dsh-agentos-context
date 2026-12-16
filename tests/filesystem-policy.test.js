import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, chmodSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assertSafeFilename, assertSafeRelativePath, inspectPathLength, classifyPathCollision, assertWritableDirectory } from '../src/context/filesystem-policy.ts'
import { createContextStore } from '../src/context/store.js'

test('filesystem policy rejects reserved, traversal, collisions and long Windows paths', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-fs-policy-'))
  try {
    assert.equal(assertSafeFilename('项目😀.md'), '项目😀.md')
    assert.throws(() => assertSafeFilename('CON.txt'), { code: 'FILENAME_RESERVED' })
    assert.throws(() => assertSafeFilename('bad/name'), { code: 'FILENAME_CONTROL' })
    assert.throws(() => assertSafeFilename('a'.repeat(256)), { code: 'FILENAME_TOO_LONG' })
    assert.throws(() => assertSafeRelativePath(dir, '../escape.db'), { code: 'PATH_ESCAPE_FORBIDDEN' })
    const nested = assertSafeRelativePath(dir, 'nested/项目😀.md')
    assert.equal(nested.normalized, 'nested/项目😀.md')
    assert.equal(classifyPathCollision('Report.md', 'report.md', { caseSensitive: false }), 'case-alias')
    assert.equal(classifyPathCollision('Report.md', 'report.md'), 'distinct')
    assert.equal(classifyPathCollision('é', 'é'), 'distinct')
    assert.equal(classifyPathCollision('é', 'é', { caseSensitive: true }), 'distinct')
    assert.equal(classifyPathCollision('é', 'é', { caseSensitive: false }), 'distinct')
    assert.equal(classifyPathCollision('é', 'é', { caseSensitive: false, unicodeInsensitive: true }), 'unicode-alias')
    assert.equal(classifyPathCollision('é', 'é', { unicodeInsensitive: true }), 'unicode-alias')
    const longRelative = 'a'.repeat(120) + '/' + 'b'.repeat(120) + '/' + 'c'.repeat(30)
    assert.throws(() => assertSafeRelativePath(dir, longRelative, { targetOs: 'win32' }), { code: 'LONG_PATH_UNSUPPORTED' })
    assert.equal(inspectPathLength(longRelative).windowsCompatible, false)
    const actual = path.join(dir, 'actual'); mkdirSync(actual)
    symlinkSync(actual, path.join(dir, 'inside'), 'dir')
    assert.doesNotThrow(() => assertSafeRelativePath(dir, 'inside/context.db'))
    const cloud = path.join(dir, 'Dropbox'); mkdirSync(cloud)
    symlinkSync(cloud, path.join(dir, 'outside'), 'dir')
    assert.throws(() => assertSafeRelativePath(dir, 'outside/context.db'), { code: 'CLOUD_SQLITE_FORBIDDEN' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('read-only directories fail closed before SQLite creation', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-fs-readonly-'))
  try {
    chmodSync(dir, 0o555)
    assert.throws(() => assertWritableDirectory(dir), { code: 'DIRECTORY_NOT_WRITABLE' })
    assert.throws(() => createContextStore({ dbPath: path.join(dir, 'context.db') }), { code: 'DIRECTORY_NOT_WRITABLE' })
    assert.equal(existsSync(path.join(dir, 'context.db')), false)
  } finally { chmodSync(dir, 0o755); rmSync(dir, { recursive: true, force: true }) }
})
