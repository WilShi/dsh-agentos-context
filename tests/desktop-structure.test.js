import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { verifyDesktop } from '../scripts/desktop/verify.mjs'
import { createPackageWithOptions } from '../desktop/node_modules/@electron/asar/lib/asar.js'
import { writeDeterministicZip } from '../scripts/cross-platform/artifact.mjs'

test('desktop structural verifier validates native architecture without native execution', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentos-desktop-structure-'))
  try {
    const app = path.join(dir, 'AgentOS Context.app')
    const resources = path.join(app, 'Contents', 'Resources')
    const executable = path.join(app, 'Contents', 'MacOS', 'AgentOS Context')
    const native = path.join(resources, 'app.asar.unpacked', 'node_modules')
    await mkdir(path.dirname(executable), { recursive: true })
    const binary = Buffer.alloc(32)
    binary.writeUInt32LE(0xfeedfacf, 0)
    binary.writeUInt32LE(0x01000007, 4)
    await writeFile(executable, binary)
    await mkdir(path.join(native, 'better-sqlite3', 'build', 'Release'), { recursive: true })
    await mkdir(path.join(native, 'sqlite-vec-darwin-x64'), { recursive: true })
    await writeFile(path.join(native, 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'), binary)
    await writeFile(path.join(native, 'sqlite-vec-darwin-x64', 'vec0.dylib'), binary)
    const ocrBinary = path.join(resources, 'app.asar.unpacked', 'desktop', 'native', 'vision-ocr')
    await mkdir(path.dirname(ocrBinary), { recursive: true })
    await writeFile(ocrBinary, binary)
    const source = path.join(dir, 'source')
    await mkdir(path.join(source, 'desktop'), { recursive: true })
    await writeFile(path.join(source, 'package.json'), JSON.stringify({ main: 'desktop/main.mjs' }))
    await writeFile(path.join(source, 'desktop', 'main.mjs'), 'app.whenReady()')
    await createPackageWithOptions(source, path.join(resources, 'app.asar'), {})
    const zip = path.join(dir, 'desktop.zip')
    await writeDeterministicZip(app, zip)
    const evidencePath = path.join(dir, 'evidence.json')
    await writeFile(evidencePath, JSON.stringify({ target: 'darwin-x64', applicationBundle: true, appPath: app, artifact: { path: zip, sha256: createHash('sha256').update(await import('node:fs/promises').then(fs => fs.readFile(zip))).digest('hex') }, nativeExecution: { status: 'Pending' }, electronExecution: { status: 'Pending' } }))
    const result = await verifyDesktop({ target: 'darwin-x64', evidence: evidencePath })
    assert.equal(result.status, 'Passed')
    assert.equal(result.nativeExecution, 'Pending')
    assert.equal(result.binaries.length, 4)
    assert.equal(result.binaries.every(row => row.architectures.includes('x64')), true)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
