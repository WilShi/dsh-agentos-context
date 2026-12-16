import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { _electron as electron } from '@playwright/test'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const exec = promisify(execFile)
const work = await mkdtemp(path.join(os.tmpdir(), 'agentos-console-e2e-'))
const appDir = path.join(work, 'app'), recommendedHome = path.join(work, 'home')
await mkdir(path.join(recommendedHome, 'Documents'), { recursive: true })
await exec('ditto', ['-x', '-k', path.join(root, 'artifacts/desktop/darwin-arm64/AgentOS Context-darwin-arm64.zip'), appDir], { timeout: 120000 })
const executable = path.join(appDir, 'AgentOS Context.app', 'Contents', 'MacOS', 'AgentOS Context')
const pageErrors = [], consoleErrors = [], screenshots = []
let application
try {
  application = await electron.launch({ executablePath: executable, env: { ...process.env, AGENTOS_DESKTOP_SMOKE: '', AGENTOS_DESKTOP_NAVIGATION_DEBUG: '1', AGENTOS_DESKTOP_BACKUP_PATH: path.join(work, 'recovery-backup.json'), AGENTOS_DESKTOP_DATA_DIR: path.join(work, 'data'), AGENTOS_RECOMMENDED_HOME: recommendedHome, AGENTOS_DIRECTORY_PICKER_FIXTURE: path.join(recommendedHome, 'Documents'), ELECTRON_DISABLE_SECURITY_WARNINGS: '1', ELECTRON_RUN_AS_NODE: '', ELECTRON_ENABLE_LOGGING: '1', AGENTOS_RECOVERY_SECRET: Buffer.alloc(32, 19).toString('base64url') }, timeout: 120000 })
  application.process().stderr.on('data', chunk => process.stderr.write(chunk))
  const page = await application.firstWindow()
  page.on('pageerror', error => pageErrors.push(String(error)))
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
  await page.waitForSelector('.ops-primary-navigation', { timeout: 60000 })
  const navIds = ['overview', 'assistant', 'sources', 'knowledge', 'memory', 'tasks', 'experiments', 'evaluation', 'decisions', 'privacy', 'models', 'settings']
  assert.equal(await page.locator('.operations-console').getAttribute('data-css-module'), 'loaded')
  assert.equal(await page.locator('.ops-primary-navigation a').count(), 12)
  assert.match(await page.locator('.ops-control-strip').innerText(), /Running/u)
  assert.equal(await page.locator('.ops-runtime-summary').innerText().then(text => text.includes('控制未接入')), false)
  const design = await page.locator('.operations-console').evaluate(element => {
    const sidebar = element.querySelector('.ops-sidebar'), metricValue = element.querySelector('.ops-metric > strong')
    return {
      background: getComputedStyle(element).backgroundColor,
      accent: getComputedStyle(element).getPropertyValue('--ops-accent').trim().toUpperCase(),
      colorScheme: getComputedStyle(element).colorScheme,
      sidebarBackground: sidebar ? getComputedStyle(sidebar).backgroundColor : null,
      metricValueDisplay: metricValue ? getComputedStyle(metricValue).display : null,
    }
  })
  assert.deepEqual(design, { background: 'rgb(244, 246, 248)', accent: '#2F6F6A', colorScheme: 'light', sidebarBackground: 'rgb(32, 41, 39)', metricValueDisplay: 'block' })
  screenshots.push('/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/console-e2e-desktop.png')
  await page.screenshot({ path: screenshots[0], fullPage: true })
  for (const id of navIds) {
    const link = page.locator('a[href="#operations/' + id + '"]')
    await link.click()
    await page.waitForURL(url => url.hash === '#operations/' + id)
    assert.equal(await link.getAttribute('aria-current'), 'page')
    assert.ok((await page.locator('#operations-main').innerText()).length > 0)
  }
  // Assistant page renders and surfaces an actionable setup hint when no model is configured.
  await page.locator('a[href="#operations/assistant"]').click()
  await page.waitForURL(url => url.hash === '#operations/assistant')
  await page.locator('.ops-assistant-panel').waitFor()
  await page.locator('.ops-assistant-input input').fill('系统状态如何？')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.waitForFunction(() => /密钥|模型|失败/.test(document.querySelector('.ops-assistant-panel')?.textContent ?? ''), undefined, { timeout: 15000 })
  await page.getByRole('button', { name: /Onboarding/u }).click()
  await page.getByRole('dialog').waitFor()
  for (let index = 0; index < 3; index++) await page.getByRole('button', { name: '下一步', exact: true }).click()
  await page.locator('#directory-documents').waitFor()
  assert.equal(await page.locator('#directory-documents').isChecked(), true)
  await page.getByRole('button', { name: '授权选中目录', exact: true }).click()
  await page.getByText('已授权', { exact: true }).waitFor()
  await writeFile(path.join(recommendedHome, 'Documents', 'native-proof-alpha.md'), 'native-proof-alpha evidence')
  await page.waitForFunction(async () => {
    const response = await window.agentosDesktop.rpc('documents/search', { scopeId: 'local:desktop', query: 'native-proof-alpha', searchMode: 'keyword', limit: 5 })
    const values = response?.value?.items ?? response?.value ?? []
    return Array.isArray(values) && values.length > 0
  }, undefined, { timeout: 15000 })
  await writeFile(path.join(recommendedHome, 'Documents', 'native-proof-beta.md'), 'native-proof-beta evidence')
  await page.waitForFunction(async () => {
    const response = await window.agentosDesktop.rpc('documents/search', { scopeId: 'local:desktop', query: 'native-proof-beta', searchMode: 'keyword', limit: 5 })
    const values = response?.value?.items ?? response?.value ?? []
    return Array.isArray(values) && values.length > 0
  }, undefined, { timeout: 15000 })
  await page.getByRole('button', { name: '撤权', exact: true }).click()
  await page.getByRole('button', { name: '确认撤权', exact: true }).click()
  await page.getByText('已撤权', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await page.getByRole('dialog').count(), 0)
  await page.keyboard.press('Meta+K')
  await page.getByPlaceholder('搜索页面或操作…').fill('进化实验')
  await page.locator('.ops-command-list button').first().click()
  await page.waitForURL(url => url.hash === '#operations/experiments')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '全局暂停', exact: true }).click()
  await page.getByRole('button', { name: '确认全局暂停', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ops-control-strip')?.textContent?.includes('Paused'))
  await page.getByRole('button', { name: '恢复运行', exact: true }).click()
  await page.getByRole('button', { name: '确认恢复运行', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ops-control-strip')?.textContent?.includes('Running'))
  await page.getByRole('button', { name: '安全停止', exact: true }).click()
  await page.locator('#ops-control-confirmation').fill('安全停止')
  await page.getByRole('button', { name: '确认安全停止', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ops-control-strip')?.textContent?.includes('SafeStopped'))
  await page.getByRole('button', { name: '恢复运行', exact: true }).click()
  await page.getByRole('button', { name: '确认恢复运行', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ops-control-strip')?.textContent?.includes('Running'))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '打开一级导航', exact: true }).click()
  assert.equal(await page.locator('.ops-sidebar-open').count(), 1)
  await page.locator('a[href="#operations/memory"]').click()
  const sidebar = await page.locator('.ops-sidebar').evaluate(element => ({ visibility: getComputedStyle(element).visibility, overflowY: getComputedStyle(element).overflowY }))
  assert.deepEqual(sidebar, { visibility: 'hidden', overflowY: 'auto' })
  for (let index = 0; index < 12; index++) await page.keyboard.press('Tab')
  assert.equal(await page.locator('.ops-sidebar a:focus').count(), 0)
  const overflow = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }))
  assert.ok(overflow.scrollWidth <= overflow.width + 1, JSON.stringify(overflow))
  const smallTargets = await page.locator('button, a[href], input, select, textarea').evaluateAll(elements => elements.filter(element => {
    const rect = element.getBoundingClientRect(), style = getComputedStyle(element)
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight && (rect.width < 44 || rect.height < 44)
  }).map(element => ({ text: element.getAttribute('aria-label') ?? element.textContent?.trim().slice(0, 50), width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height })))
  assert.deepEqual(smallTargets, [])
  const embeddedPrimary = await page.locator('.operations-console .oc-btn-primary').first().evaluate(element => ({ background: getComputedStyle(element).backgroundColor, color: getComputedStyle(element).color, borderRadius: getComputedStyle(element).borderRadius }))
  assert.deepEqual(embeddedPrimary, { background: 'rgb(47, 111, 106)', color: 'rgb(255, 255, 255)', borderRadius: '4px' })
  screenshots.push('/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/console-e2e-mobile.png')
  await page.screenshot({ path: screenshots[1], fullPage: true })
  assert.deepEqual(pageErrors, [])
  await page.evaluate(() => { window.location.href = 'https://127.0.0.1:9/navigation-should-be-blocked' }).catch(error => {
    if (!String(error?.message ?? error).includes('Execution context was destroyed')) throw error
  })
  await page.waitForTimeout(200)
  assert.equal(new URL(page.url()).protocol, 'file:')
  await page.waitForFunction(() => typeof window.agentosDesktop?.rpc === 'function', { timeout: 5000 })
  const runtimeAfterNavigation = await page.evaluate(() => window.agentosDesktop.rpc('runtime/get', {}))
  assert.equal(runtimeAfterNavigation.ok, true)
  const forbiddenBackup = await page.evaluate(() => window.agentosDesktop.rpc('ops/backup', {}).catch(error => String(error?.message ?? error)))
  assert.match(forbiddenBackup, /RPC_METHOD_FORBIDDEN/)
  const nativeBackup = await page.evaluate(() => window.agentosDesktop.backup())
  assert.equal(nativeBackup.ok, true)
  assert.equal(nativeBackup.path.endsWith('recovery-backup.json'), true)
  assert.equal(Object.hasOwn(nativeBackup, 'recoverySecret'), false)
  const { readFile: readBackupFile, stat: statBackupFile } = await import('node:fs/promises')
  const backupStat = await statBackupFile(nativeBackup.path)
  assert.equal(backupStat.mode & 0o777, 0o600)
  const backupJson = JSON.parse(await readBackupFile(nativeBackup.path, 'utf8'))
  assert.equal(typeof backupJson.recoverySecret, 'string')
  assert.deepEqual(consoleErrors.filter(text => !text.includes('favicon')), [])
  console.log(JSON.stringify({ ok: true, navigation: 12, navigationGuard: true, backupRendererForbidden: true, nativeBackupPathOnly: true, design, commandPalette: true, onboarding: true, directoryGrant: true, directoryRevoke: true, directoryEvidence: true, runtimeControls: ['Paused', 'Running', 'SafeStopped', 'Running'], mobile: { width: 390, minTargetPx: 44, overflow: false, embeddedPrimary }, screenshots, consoleErrors: 0, pageErrors: 0 }))
} finally {
  if (application) await application.close()
  await rm(work, { recursive: true, force: true })
}
