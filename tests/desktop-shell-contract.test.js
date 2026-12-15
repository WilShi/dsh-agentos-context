import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

test('desktop shell keeps renderer isolation, IPC sender checks and root package protection', async () => {
  const main = await readFile('desktop/main.mjs', 'utf8')
  const preload = await readFile('desktop/preload.cjs', 'utf8')
  const builder = await readFile('scripts/desktop/build.mjs', 'utf8')
  assert.match(main, /contextIsolation: true/)
  assert.match(main, /nodeIntegration: false/)
  assert.match(main, /sandbox: true/)
  assert.match(main, /will-navigate/)
  assert.match(main, /protocol !== 'file:'/)
  assert.match(main, /event.sender !== mainWindow.webContents/)
  assert.doesNotMatch(main, /createServer|\.listen\(/)
  assert.match(preload, /contextBridge.exposeInMainWorld/)
  assert.doesNotMatch(preload, /require('node:fs')|require('node:child_process')/)
  assert.match(builder, /ROOT_PACKAGE_MUTATED/)
  assert.match(builder, /after-production-install/)
  assert.match(builder, /after-electron-rebuild/)
  assert.match(builder, /after-packager/)
})
