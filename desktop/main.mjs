import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { createElectronRecoverySecretStore } from './recovery-secret-store.mjs'
import path from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { inspectImage } from '../lib/index.js'
import { createLocalHost } from './local-host.mjs'
import { isRendererRpcMethodAllowed } from './rpc-allowlist.mjs'

const directory = path.dirname(fileURLToPath(import.meta.url))
let mainWindow = null
let host = null
let closing = false
const smoke = process.env.AGENTOS_DESKTOP_SMOKE === '1' || process.argv.includes('--smoke-test')

async function closeHost() {
  if (closing) return
  closing = true
  if (smoke) console.error('[desktop] close-start')
  try { await host?.close(); if (smoke) console.error('[desktop] close-done') } finally { host = null }
}

async function createWindow() {
  const window = new BrowserWindow({
    width: 1440, height: 960, minWidth: 960, minHeight: 640, show: !smoke,
    webPreferences: {
      preload: path.join(directory, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  })
  mainWindow = window
  if (smoke) console.error('[desktop] window-created')
  window.on('closed', () => { if (mainWindow === window) mainWindow = null })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const blockNavigation = (event, url, source) => {
    try { if (new URL(url).protocol !== 'file:') { if (smoke || process.env.AGENTOS_DESKTOP_NAVIGATION_DEBUG === '1') console.error('[desktop] navigation-blocked ' + source); event.preventDefault() } }
    catch { event.preventDefault() }
  }
  window.webContents.on('will-navigate', (event, url) => blockNavigation(event, url, 'will-navigate'))
  window.webContents.on('will-frame-navigate', (event, url, isMainFrame) => { if (isMainFrame) blockNavigation(event, url, 'will-frame-navigate') })
  if (smoke) console.error('[desktop] load-start')
  await window.loadFile(path.join(directory, 'renderer', 'index.html'))
  if (smoke) console.error('[desktop] load-done')
  if (smoke) {
    if (smoke) console.error('[desktop] runtime-start')
    const runtime = await host.rpc('runtime/get', {})
    if (smoke) console.error('[desktop] runtime-done')
    const health = await host.rpc('ops/health', {})
    if (smoke) console.error('[desktop] health-done')
    await host.rpc('memory/save', { scopeId: 'local:desktop', content: 'desktop smoke marker', kind: 'fact' })
    if (smoke) console.error('[desktop] save-done')
    const found = await host.rpc('memory/search', { scopeId: 'local:desktop', query: 'desktop smoke marker', limit: 5 })
    if (smoke) console.error('[desktop] search-done')
    const values = Array.isArray(found?.value) ? found.value : Array.isArray(found?.value?.items) ? found.value.items : []
    if (!runtime?.value || !health?.value || values.length === 0) throw new Error('DESKTOP_SMOKE_FAILED')
    const uploaded = await host.rpc('document/upload', { scopeId: 'local:desktop', filename: 'desktop-smoke.md', mimeType: 'text/markdown', content: 'desktop knowledge marker', metadata: {} })
    if (smoke) console.error('[desktop] upload-result ' + JSON.stringify(uploaded))
    const knowledge = await host.rpc('documents/search', { scopeId: 'local:desktop', query: 'desktop knowledge marker', searchMode: 'keyword', limit: 5 })
    if (smoke) console.error('[desktop] knowledge-result ' + JSON.stringify(knowledge))
    const chunks = Array.isArray(knowledge?.value) ? knowledge.value : knowledge?.value?.items ?? knowledge?.value?.chunks ?? []
    if (!uploaded?.value || chunks.length === 0) throw new Error('DESKTOP_KNOWLEDGE_SMOKE_FAILED')
    const workerRtf = Buffer.from('{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Arial}}\\f0\\fs24 Worker isolated')
    const workerUploaded = await host.rpc('document/upload', { scopeId: 'local:desktop', filename: 'worker-smoke.rtf', mimeType: 'application/rtf', dataBase64: workerRtf.toString('base64') })
    const workerKnowledge = await host.rpc('documents/search', { scopeId: 'local:desktop', query: 'Worker isolated', searchMode: 'keyword', limit: 5 })
    const workerChunks = Array.isArray(workerKnowledge?.value) ? workerKnowledge.value : workerKnowledge?.value?.items ?? workerKnowledge?.value?.chunks ?? []
    if (smoke) console.error('[desktop] worker-upload-result ' + JSON.stringify(workerUploaded))
    if (smoke) console.error('[desktop] worker-knowledge-result ' + JSON.stringify(workerKnowledge))
    if (!workerUploaded?.value || workerChunks.length === 0) throw new Error('DESKTOP_WORKER_SMOKE_FAILED')
    const ocrBytes = await readFile(path.join(directory, 'native', 'ocr-smoke.png'))
    const ocrInspection = inspectImage(ocrBytes, 'image/png')
    const ocrProvider = host.context.ocrProviders['macos-vision']
    const ocrAvailable = await ocrProvider.available()
    if (process.platform === 'darwin' && !ocrAvailable) throw new Error('DESKTOP_OCR_UNAVAILABLE')
    let ocrFound = false
    if (ocrAvailable) {
      const ocrResult = await ocrProvider.recognize({ image: { bytes: ocrBytes, sha256: ocrInspection.sha256, mimeType: 'image/png', inspection: ocrInspection }, provider: host.context.ocrDefaultProvider, attempt: 1, signal: new AbortController().signal })
      if (!/AGENTOS/iu.test(ocrResult.text) || !/2026/u.test(ocrResult.text)) throw new Error('DESKTOP_OCR_SMOKE_FAILED')
      ocrFound = true
    }
    console.log(JSON.stringify({ ok: true, runtime: 'electron', state: runtime.value.state, health: health.value.status, memoryFound: true, knowledgeFound: true, workerFound: true, ocrFound, ocrAvailable }))
    await closeHost()
    app.exit(0)
  }
}

app.whenReady().then(async () => {
  if (smoke) {
    const requested = Number(process.env.AGENTOS_DESKTOP_SMOKE_TIMEOUT_MS ?? 30000)
    const timeoutMs = Number.isFinite(requested) ? Math.min(300000, Math.max(1000, requested)) : 30000
    setTimeout(() => { console.error('[desktop] smoke-watchdog'); app.exit(2) }, timeoutMs)
  }
  if (smoke) console.error('[desktop] host-start')
  const dataDir = process.env.AGENTOS_DESKTOP_DATA_DIR ?? path.join(app.getPath('userData'), 'context')
  host = await createLocalHost({
    dataDir,
    ...(process.env.AGENTOS_DESKTOP_SCOPE ? { scopeId: process.env.AGENTOS_DESKTOP_SCOPE } : {}),
    ...(process.env.AGENTOS_DESKTOP_GATEWAY_URL ? {
      config: { distillBaseUrl: process.env.AGENTOS_DESKTOP_GATEWAY_URL, embeddingBaseUrl: process.env.AGENTOS_DESKTOP_GATEWAY_URL, apiKeyEnv: 'AGENTOS_CONTEXT_API_KEY', distillModel: process.env.AGENTOS_DESKTOP_MODEL || '', answerModel: process.env.AGENTOS_DESKTOP_MODEL || '', allowRemoteModels: true, embeddingProvider: 'off', sourceAutoStart: false },
      credentials: { resolve: async () => process.env.AGENTOS_CONTEXT_API_KEY ? { value: process.env.AGENTOS_CONTEXT_API_KEY } : undefined, describe: async () => ({ configured: !!process.env.AGENTOS_CONTEXT_API_KEY }) },
    } : {}),
    recoverySecretStore: createElectronRecoverySecretStore({ directory: path.join(dataDir, 'security') }),
    homeDirectory: process.env.AGENTOS_RECOMMENDED_HOME,
    directoryPicker: async ({ directoryIds }) => {
      if (process.env.AGENTOS_DIRECTORY_PICKER_FIXTURE) return { paths: process.env.AGENTOS_DIRECTORY_PICKER_FIXTURE.split(path.delimiter), bookmarks: null }
      const options = { title: '选择只读目录', buttonLabel: '授权只读访问', properties: ['openDirectory', 'multiSelections'], ...(process.platform === 'darwin' ? { securityScopedBookmarks: true } : {}) }
      const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
      return { paths: result.canceled ? [] : result.filePaths, bookmarks: result.bookmarks ?? null }
    },
  })
  if (smoke) console.error('[desktop] host-ready')
  ipcMain.handle('agentos-context:rpc', async (event, input) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('RPC_SENDER_FORBIDDEN')
    if (!input || typeof input.method !== 'string') throw new Error('INVALID_RPC_INPUT')
    if (!isRendererRpcMethodAllowed(input.method)) throw new Error('RPC_METHOD_FORBIDDEN')
    return host.rpc(input.method, input.payload ?? {})
  })
  ipcMain.handle('agentos-context:ops-backup', async (event, input) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('BACKUP_SENDER_FORBIDDEN')
    const result = await host.rpc('ops/backup', input ?? {})
    if (!result?.ok) throw Object.assign(new Error('Backup failed'), { code: result?.error?.code ?? 'BACKUP_FAILED' })
    let target = process.env.AGENTOS_DESKTOP_BACKUP_PATH
    if (!target) {
      const selection = await dialog.showSaveDialog(mainWindow, { title: '保存恢复备份', defaultPath: path.join(app.getPath('documents'), 'agentos-recovery.json') })
      target = selection.filePath
    }
    if (!target) return { ok: false, cancelled: true }
    await writeFile(target, JSON.stringify(result.value ?? result, null, 2), { mode: 0o600 })
    return { ok: true, path: target }
  })
  ipcMain.handle('agentos-directory:pick', async (event, input) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('DIRECTORY_PICKER_SENDER_FORBIDDEN')
    return host.pickDirectories(input ?? {})
  })
  ipcMain.handle('agentos-context:close', event => {
    if (mainWindow && event.sender === mainWindow.webContents) mainWindow.close()
  })
  await createWindow()
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) void createWindow() })
}).catch(error => {
  console.error(JSON.stringify({ ok: false, code: error?.code ?? 'DESKTOP_START_FAILED', detail: String(error?.message ?? error).slice(0, 500) }))
  app.exit(1)
})

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('before-quit', () => { void closeHost() })
