import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, mkdir, writeFile, symlink, access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runLifecycleSuite, uninstallRelease } from '../scripts/cross-platform/lifecycle.mjs'
import { readJson } from '../scripts/cross-platform/common.mjs'

const archive = path.resolve('artifacts/cross-platform/darwin-arm64/artifacts/agentos-context-darwin-arm64.zip')
async function exists(file) { try { await access(file); return true } catch { return false } }

test('lifecycle uninstall preserves data by default, supports reinstall and explicit cleanup', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentos-uninstall-suite-'))
  try {
    const result = await runLifecycleSuite({ archive, target: 'darwin-arm64', workRoot: path.join(dir, 'suite'), smoke: false, binding: { device_id: 'synthetic-darwin-arm64@1', device_generation: 1 } })
    assert.equal(result.uninstall.status, 'Passed')
    assert.equal(result.reinstall.status, 'Passed')
    assert.equal(result.uninstall.userDataPreserved, true)
    assert.equal(result.uninstall.recoveryAvailable, true)
    const installRoot = path.join(result.workRoot, 'install'), userDataRoot = path.join(result.workRoot, 'user-data')
    const state = await readJson(path.join(installRoot, 'state.json'))
    assert.equal(state.current.sha256, result.upgrade.artifactSha256)
    assert.equal(await exists(path.join(userDataRoot, 'synthetic-user-state.json')), true)
    const cleanup = await uninstallRelease({ installRoot, userDataRoot, keepRecovery: false, removeReleases: true, removeCache: true })
    assert.equal(cleanup.recoveryAvailable, false)
    assert.equal(await exists(path.join(installRoot, 'releases')), false)
    assert.equal(await exists(path.join(installRoot, 'cache')), false)
    assert.equal(await exists(path.join(userDataRoot, 'synthetic-user-state.json')), true)
    await assert.rejects(uninstallRelease({ installRoot, userDataRoot, removeUserData: true }), { message: /UNINSTALL_CONFIRMATION_REQUIRED/u })
    assert.equal(await exists(path.join(userDataRoot, 'synthetic-user-state.json')), true)
    const erased = await uninstallRelease({ installRoot, userDataRoot, keepRecovery: false, removeUserData: true, confirmation: 'UNINSTALL_DELETE_USER_DATA' })
    assert.equal(erased.userDataPreserved, false)
    assert.equal(erased.secureErase, false)
    assert.equal(await exists(userDataRoot), false)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('uninstall refuses unsafe roots, symlink roots and unconfirmed data deletion without side effects', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentos-uninstall-guard-'))
  try {
    const userDataRoot = path.join(dir, 'user')
    await mkdir(userDataRoot, { recursive: true })
    await writeFile(path.join(userDataRoot, 'keep.txt'), 'synthetic')
    await assert.rejects(uninstallRelease({ installRoot: '/', userDataRoot }), { message: /UNINSTALL_ROOT_UNSAFE/u })
    await assert.rejects(uninstallRelease({ installRoot: dir, userDataRoot: dir }), { message: /UNINSTALL_ROOT_UNSAFE/u })
    const link = path.join(dir, 'link')
    await symlink(dir, link, 'dir')
    await assert.rejects(uninstallRelease({ installRoot: link }), { message: /UNINSTALL_ROOT_SYMLINK/u })
    await assert.rejects(uninstallRelease({ installRoot: dir, removeUserData: true, confirmation: 'UNINSTALL_DELETE_USER_DATA' }), { message: /UNINSTALL_USER_DATA_ROOT_REQUIRED/u })
    assert.equal(await readFile(path.join(userDataRoot, 'keep.txt'), 'utf8'), 'synthetic')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
