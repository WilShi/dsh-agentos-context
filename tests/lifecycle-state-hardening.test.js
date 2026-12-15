import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { writeDeterministicZip } from '../scripts/cross-platform/artifact.mjs'
import { installRelease, uninstallRelease } from '../scripts/cross-platform/lifecycle.mjs'
import { getTarget, hostTargetId } from '../scripts/cross-platform/matrix.mjs'
import { readJson } from '../scripts/cross-platform/common.mjs'

async function archiveWithSmoke(dir, smoke) {
  const target = hostTargetId(), definition = getTarget(target), payload = path.join(dir, 'payload')
  await mkdir(path.join(payload, 'lib'), { recursive: true })
  await writeFile(path.join(payload, 'lib', 'index.js'), 'export const synthetic = true;\n')
  await writeFile(path.join(payload, 'payload.json'), JSON.stringify({ schema: 'agentos-portable-payload/v1', target, os: definition.os, arch: definition.arch, nodeAbi: definition.nodeAbi, electronAbi: definition.electron.abi, dependencies: {} }))
  await writeFile(path.join(payload, 'smoke.mjs'), smoke)
  const archive = path.join(dir, 'artifact.zip')
  await writeDeterministicZip(payload, archive)
  return { archive, target }
}

test('missing installRoot and malformed state fail closed without changing files', async () => {
  await assert.rejects(uninstallRelease({}), { message: /INSTALL_ROOT_REQUIRED/u })
  await assert.rejects(installRelease({ archive: path.resolve('artifacts/cross-platform/darwin-arm64/artifacts/agentos-context-darwin-arm64.zip'), target: 'darwin-arm64', smoke: false }), { message: /INSTALL_ROOT_REQUIRED/u })
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentos-state-corrupt-'))
  try {
    const statePath = path.join(dir, 'state.json')
    await writeFile(statePath, '{not-json')
    await assert.rejects(installRelease({ archive: path.resolve('artifacts/cross-platform/darwin-arm64/artifacts/agentos-context-darwin-arm64.zip'), installRoot: dir, target: 'darwin-arm64', smoke: false }), { message: /INSTALL_STATE_UNREADABLE/u })
    assert.equal(await readFile(statePath, 'utf8'), '{not-json')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('compatible unknown state fields survive install and smoke receives no inherited secrets', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentos-state-compatible-'))
  const previousSecret = process.env.AGENTOS_RECOVERY_SECRET, previousArk = process.env.ARK_API_KEY
  process.env.AGENTOS_RECOVERY_SECRET = 'synthetic-secret-value'
  process.env.ARK_API_KEY = 'synthetic-ark-value'
  try {
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ schema: 'agentos-portable-install-state/v1', current: null, previous: null, history: [], futureField: { keep: true } }))
    const fixture = await archiveWithSmoke(dir, "console.log(JSON.stringify({recoveryPresent:Boolean(process.env.AGENTOS_RECOVERY_SECRET),arkPresent:Boolean(process.env.ARK_API_KEY),state:'Running'}))")
    const result = await installRelease({ archive: fixture.archive, installRoot: dir, target: fixture.target })
    assert.equal(result.status, 'Passed')
    assert.equal(result.smoke.probe.recoveryPresent, false)
    assert.equal(result.smoke.probe.arkPresent, false)
    const state = await readJson(path.join(dir, 'state.json'))
    assert.deepEqual(state.futureField, { keep: true })
  } finally {
    if (previousSecret === undefined) delete process.env.AGENTOS_RECOVERY_SECRET; else process.env.AGENTOS_RECOVERY_SECRET = previousSecret
    if (previousArk === undefined) delete process.env.ARK_API_KEY; else process.env.ARK_API_KEY = previousArk
    await rm(dir, { recursive: true, force: true })
  }
})
