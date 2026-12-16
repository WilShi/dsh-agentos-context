import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { _electron as electron } from '@playwright/test'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const exec = promisify(execFile)
const work = await mkdtemp(path.join(os.tmpdir(), 'agentos-assistant-shot-'))
const appDir = path.join(work, 'app'), home = path.join(work, 'home')
await mkdir(path.join(home, 'Documents'), { recursive: true })
await exec('ditto', ['-x', '-k', path.join(root, 'artifacts/desktop/darwin-arm64/AgentOS Context-darwin-arm64.zip'), appDir], { timeout: 120000 })
let app
try {
  app = await electron.launch({ executablePath: path.join(appDir, 'AgentOS Context.app', 'Contents', 'MacOS', 'AgentOS Context'), env: { ...process.env, AGENTOS_DESKTOP_DATA_DIR: path.join(work, 'data'), AGENTOS_RECOMMENDED_HOME: home, AGENTOS_DIRECTORY_PICKER_FIXTURE: path.join(home, 'Documents'), AGENTOS_RECOVERY_SECRET: Buffer.alloc(32, 19).toString('base64url'), ELECTRON_RUN_AS_NODE: '' }, timeout: 120000 })
  const page = await app.firstWindow()
  await page.waitForSelector('.ops-primary-navigation', { timeout: 60000 })
  await page.locator('a[href="#operations/assistant"]').click()
  await page.waitForURL(u => u.hash === '#operations/assistant')
  await page.locator('.ops-assistant-panel').waitFor()
  await page.locator('.ops-assistant-input input').fill('系统状态如何？帮我找关于 Aurora 的记忆')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.waitForFunction(() => /密钥|模型|失败/.test(document.querySelector('.ops-assistant-list')?.textContent ?? ''), undefined, { timeout: 15000 })
  await page.screenshot({ path: '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/interaction-assistant.png', fullPage: true })
  console.log(JSON.stringify({ ok: true }))
} finally { await app?.close(); await rm(work, { recursive: true, force: true }) }
