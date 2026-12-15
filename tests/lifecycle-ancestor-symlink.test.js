import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, symlink, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { installRelease, recoverRelease, uninstallRelease } from '../scripts/cross-platform/lifecycle.mjs'

test('lifecycle rejects symlinked ancestors before any deletion or installation', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentos-ancestor-guard-')), real = path.join(dir, 'real')
  try {
    await mkdir(real, { recursive: true })
    const link = path.join(dir, 'link')
    await symlink(real, link, 'dir')
    const installRoot = path.join(link, 'install'), userDataRoot = path.join(link, 'user')
    await mkdir(userDataRoot, { recursive: true })
    await writeFile(path.join(userDataRoot, 'keep.txt'), 'synthetic')
    await assert.rejects(uninstallRelease({ installRoot, userDataRoot, keepRecovery: false, removeReleases: true, removeCache: true, removeUserData: true, confirmation: 'UNINSTALL_DELETE_USER_DATA' }), { message: /UNINSTALL_ROOT_SYMLINK/u })
    assert.equal(await readFile(path.join(userDataRoot, 'keep.txt'), 'utf8'), 'synthetic')
    await assert.rejects(installRelease({ archive: path.resolve('artifacts/cross-platform/darwin-arm64/artifacts/agentos-context-darwin-arm64.zip'), installRoot, target: 'darwin-arm64', smoke: false }), { message: /UNINSTALL_ROOT_SYMLINK/u })
    await assert.rejects(recoverRelease({ installRoot, target: 'darwin-arm64', smoke: false }), { message: /UNINSTALL_ROOT_SYMLINK/u })
  } finally { await rm(dir, { recursive: true, force: true }) }
})
