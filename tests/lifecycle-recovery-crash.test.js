import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { writeDeterministicZip } from '../scripts/cross-platform/artifact.mjs'
import { installRelease, recoverRelease } from '../scripts/cross-platform/lifecycle.mjs'
import { getTarget, hostTargetId } from '../scripts/cross-platform/matrix.mjs'

test('recovery restores the previous release when the state commit fails after replacement', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentos-recovery-crash-'))
  try {
    const target = hostTargetId(), definition = getTarget(target), payload = path.join(dir, 'payload')
    await mkdir(path.join(payload, 'lib'), { recursive: true })
    await writeFile(path.join(payload, 'lib', 'index.js'), 'export const synthetic = true;\n')
    await writeFile(path.join(payload, 'payload.json'), JSON.stringify({ schema: 'agentos-portable-payload/v1', target, os: definition.os, arch: definition.arch, nodeAbi: definition.nodeAbi, electronAbi: definition.electron.abi, dependencies: {} }))
    const archive = path.join(dir, 'artifact.zip')
    await writeDeterministicZip(payload, archive)
    const installRoot = path.join(dir, 'install')
    await installRelease({ archive, installRoot, target, smoke: false })
    const statePath = path.join(installRoot, 'state.json'), before = await readFile(statePath, 'utf8')
    const state = JSON.parse(before), currentRoot = path.join(installRoot, 'releases', state.current.sha256)
    await writeFile(path.join(currentRoot, 'lib', 'recovery-corruption.txt'), 'damage')
    const originalRename = fs.rename
    t.mock.method(fs, 'rename', async (from, to) => {
      if (String(from).endsWith('state.json.tmp-' + process.pid)) throw new Error('INJECTED_STATE_COMMIT_FAILURE')
      return originalRename(from, to)
    })
    await assert.rejects(recoverRelease({ installRoot, target, smoke: false }), /RECOVERY_FAILED/u)
    assert.equal(await readFile(statePath, 'utf8'), before)
    assert.equal(await readFile(path.join(currentRoot, 'lib', 'index.js'), 'utf8'), 'export const synthetic = true;\n')
    assert.equal(await readFile(path.join(currentRoot, 'lib', 'recovery-corruption.txt'), 'utf8'), 'damage')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
