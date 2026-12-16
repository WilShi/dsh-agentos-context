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
const work = await mkdtemp(path.join(os.tmpdir(), 'agentos-interactions-'))
const appDir = path.join(work, 'app'), recommendedHome = path.join(work, 'home')
await mkdir(path.join(recommendedHome, 'Documents'), { recursive: true })
await exec('ditto', ['-x', '-k', path.join(root, 'artifacts/desktop/darwin-arm64/AgentOS Context-darwin-arm64.zip'), appDir], { timeout: 120000 })
const executable = path.join(appDir, 'AgentOS Context.app', 'Contents', 'MacOS', 'AgentOS Context')
const pageErrors = [], consoleErrors = [], screenshots = [], findings = []
const shot = async (page, name) => { const p = '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/interaction-' + name + '.png'; await page.screenshot({ path: p, fullPage: true }); screenshots.push(p) }
let application
try {
  application = await electron.launch({ executablePath: executable, env: { ...process.env, AGENTOS_DESKTOP_SMOKE: '', AGENTOS_DESKTOP_DATA_DIR: path.join(work, 'data'), AGENTOS_RECOMMENDED_HOME: recommendedHome, AGENTOS_DIRECTORY_PICKER_FIXTURE: path.join(recommendedHome, 'Documents'), AGENTOS_RECOVERY_SECRET: Buffer.alloc(32, 19).toString('base64url'), ELECTRON_DISABLE_SECURITY_WARNINGS: '1', ELECTRON_RUN_AS_NODE: '' }, timeout: 120000 })
  const page = await application.firstWindow()
  page.on('pageerror', e => pageErrors.push(String(e)))
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()) })
  await page.waitForSelector('.ops-primary-navigation', { timeout: 60000 })
  const rpc = (method, payload) => page.evaluate(([m, p]) => window.agentosDesktop.rpc(m, p), [method, payload])

  // Grant Documents via onboarding so a real scope exists.
  await page.getByRole('button', { name: /Onboarding/u }).click()
  await page.getByRole('dialog').waitFor()
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: '下一步', exact: true }).click()
  await page.locator('#directory-documents').waitFor()
  await page.getByRole('button', { name: '授权选中目录', exact: true }).click()
  await page.getByText('已授权', { exact: true }).waitFor()
  await page.keyboard.press('Escape')

  // ---- Memory journey ----
  await page.locator('a[href="#operations/memory"]').click()
  await page.waitForURL(u => u.hash === '#operations/memory')
  await page.getByRole('button', { name: '记住一条', exact: true }).click()
  const editorTextarea = page.locator('.ops-embedded-page textarea').first()
  await editorTextarea.waitFor({ timeout: 10000 })
  await editorTextarea.fill('交叉测试记忆：项目 Aurora 的发布窗口定在周五下午。')
  await page.locator('.ops-embedded-page button', { hasText: '确认' }).last().click()
  await page.waitForFunction(async () => {
    const r = await window.agentosDesktop.rpc('memory/search', { scopeId: 'local:desktop', query: 'Aurora', limit: 5 })
    const items = r?.value?.items ?? []
    return items.some(i => /Aurora/.test(i.content))
  }, undefined, { timeout: 15000 })
  findings.push('memory-save-ok')
  await shot(page, 'memory-saved')
  // search via UI
  const memSearch = page.getByPlaceholder('搜索记忆或对象')
  await memSearch.fill('Aurora')
  await page.waitForTimeout(600)
  const memListText = await page.locator('.ops-embedded-page').innerText()
  assert.ok(/Aurora/.test(memListText), 'memory search UI shows result')
  findings.push('memory-search-ui-ok')

  // ---- Knowledge journey ----
  await page.locator('a[href="#operations/knowledge"]').click()
  await page.waitForURL(u => u.hash === '#operations/knowledge')
  const proofFile = path.join(work, 'cross-proof.md')
  await writeFile(proofFile, '交叉测试知识：Aurora 项目的回滚预案由运维团队负责执行。')
  const fileInput = page.locator('input[type="file"]').first()
  await fileInput.setInputFiles(proofFile)
  await page.waitForFunction(async () => {
    const r = await window.agentosDesktop.rpc('documents/search', { scopeId: 'local:desktop', query: '回滚预案', searchMode: 'keyword', limit: 5 })
    const items = r?.value?.items ?? r?.value ?? []
    return Array.isArray(items) && items.length > 0
  }, undefined, { timeout: 20000 })
  findings.push('knowledge-upload-ok')
  const knowSearch = page.getByPlaceholder('输入内容进行语义检索')
  await knowSearch.fill('回滚预案')
  await page.waitForTimeout(800)
  await shot(page, 'knowledge-search')
  const knowText = await page.locator('.ops-embedded-page').innerText()
  assert.ok(/回滚预案|cross-proof/.test(knowText), 'knowledge search UI shows result')
  findings.push('knowledge-search-ui-ok')

  // ---- Settings journey ----
  await page.locator('a[href="#operations/settings"]').click()
  await page.waitForURL(u => u.hash === '#operations/settings')
  await shot(page, 'settings')
  const settingsText = await page.locator('#operations-main').innerText()
  assert.ok(settingsText.length > 0, 'settings page renders')
  findings.push('settings-render-ok')

  // ---- Accessibility cross-checks ----
  for (const id of ['overview', 'sources', 'knowledge', 'memory', 'tasks', 'experiments', 'evaluation', 'decisions', 'privacy', 'models', 'settings']) {
    await page.locator('a[href="#operations/' + id + '"]').click()
    await page.waitForURL(u => u.hash === '#operations/' + id)
    const current = await page.locator('a[href="#operations/' + id + '"]').getAttribute('aria-current')
    assert.equal(current, 'page', 'aria-current on ' + id)
    const main = await page.locator('#operations-main').innerText()
    if (!main.trim()) findings.push('EMPTY_PAGE:' + id)
  }
  findings.push('nav-aria-current-ok')
  await page.locator('a[href="#operations/overview"]').click()
  await page.waitForURL(u => u.hash === '#operations/overview')
  await shot(page, 'overview-final')

  assert.deepEqual(consoleErrors.filter(t => !t.includes('favicon')), [])
  assert.deepEqual(pageErrors, [])
  console.log(JSON.stringify({ ok: true, findings, screenshots, consoleErrors: 0, pageErrors: 0 }, null, 2))
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: String(error?.message ?? error), findings, screenshots, consoleErrors, pageErrors }, null, 2))
  process.exitCode = 1
} finally {
  await application?.close()
  await rm(work, { recursive: true, force: true })
}
