import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildTarget } from '../scripts/cross-platform/build.mjs'

function fixtureModules(root) {
  const modules = path.join(root, 'node_modules')
  const binary = Buffer.alloc(32)
  binary.writeUInt32LE(0xfeedfacf, 0)
  binary.writeUInt32LE(0x01000007, 4)
  const files = {
    'better-sqlite3/package.json': JSON.stringify({ name: 'better-sqlite3', version: '0.0.0' }),
    'better-sqlite3/lib/index.js': 'module.exports = {}',
    'better-sqlite3/build/Release/better_sqlite3.node': binary,
    'bindings/package.json': JSON.stringify({ name: 'bindings', version: '0.0.0' }),
    'file-uri-to-path/package.json': JSON.stringify({ name: 'file-uri-to-path', version: '0.0.0' }),
    'sqlite-vec/package.json': JSON.stringify({ name: 'sqlite-vec', version: '0.1.9' }),
    'sqlite-vec/index.cjs': '',
    'sqlite-vec/index.mjs': '',
    'sqlite-vec/index.d.ts': '',
    'sqlite-vec/LICENSE': '',
    'sqlite-vec/README.md': '',
    'sqlite-vec-darwin-x64/package.json': JSON.stringify({ name: 'sqlite-vec-darwin-x64', version: '0.1.9' }),
    'sqlite-vec-darwin-x64/vec0.dylib': binary,
  }
  for (const [relative, value] of Object.entries(files)) {
    const target = path.join(modules, relative)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, value)
  }
  return modules
}

test('cross-build produces a structural artifact without claiming native execution', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-cross-build-test-'))
  try {
    const evidence = await buildTarget({ target: 'darwin-x64', out: dir, releaseKind: 'DevelopmentRelease', allowCrossBuild: true, dependencyRoot: fixtureModules(dir), build: false })
    assert.equal(evidence.status, 'Pending')
    assert.equal(evidence.execution, 'cross-build')
    assert.equal(evidence.nativeExecution.status, 'Pending')
    assert.equal(evidence.lifecycle.install.status, 'Pending')
    assert.equal(evidence.finalArtifactReverified, true)
    assert.equal(evidence.validation.binaries.length, 2)
    assert.equal(evidence.validation.binaries.every(row => row.architectures.includes('x64')), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
