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
const work = await mkdtemp(path.join(os.tmpdir(), 'agentos-qa-'))
const appDir = path.join(work, 'app'), home = path.join(work, 'home')
await mkdir(path.join(home, 'Documents'), { recursive: true })
await exec('ditto', ['-x', '-k', path.join(root, 'artifacts/desktop/darwin-arm64/AgentOS Context-darwin-arm64.zip'), appDir], { timeout: 120000 })
const executable = path.join(appDir, 'AgentOS Context.app', 'Contents', 'MacOS', 'AgentOS Context')
const pageErrors = [], consoleErrors = [], findings = [], shots = []
const shot = async (page, name) => { const p = '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/qa-' + name + '.png'; await page.screenshot({ path: p, fullPage: true }); shots.push(name) }
let application
try {
  application = await electron.launch({ executablePath: executable, env: { ...process.env, AGENTOS_DESKTOP_SMOKE: '', AGENTOS_DESKTOP_DATA_DIR: path.join(work, 'data'), AGENTOS_RECOMMENDED_HOME: home, AGENTOS_DIRECTORY_PICKER_FIXTURE: path.join(home, 'Documents'), AGENTOS_RECOVERY_SECRET: Buffer.alloc(32, 19).toString('base64url'), ELECTRON_DISABLE_SECURITY_WARNINGS: '1', ELECTRON_RUN_AS_NODE: '' }, timeout: 120000 })
  const page = await application.firstWindow()
  page.on('pageerror', e => pageErrors.push(String(e)))
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()) })
  await page.waitForSelector('.ops-primary-navigation', { timeout: 60000 })
  const rpc = (method, payload) => page.evaluate(([m, p]) => window.agentosDesktop.rpc(m, p), [method, payload])
  const goto = async (id) => { await page.locator('a[href="#operations/' + id + '"]').click(); await page.waitForURL(u => u.hash === '#operations/' + id); await page.waitForTimeout(650) }
  const text = () => page.locator('.ops-main').innerText()

  // grant Documents via onboarding
  await page.getByRole('button', { name: /Onboarding/u }).click()
  await page.getByRole('dialog').waitFor()
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: '下一步', exact: true }).click()
  await page.locator('#directory-documents').waitFor()
  await page.getByRole('button', { name: '授权选中目录', exact: true }).click()
  await page.getByText('已授权', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  findings.push('onboarding-grant-ok')

  // seed rich data
  for (const [content, kind] of [['项目 Aurora 的发布窗口定在周五下午。', 'note'], ['用户偏好简洁、直接的回答风格。', 'preference'], ['运维团队负责 Aurora 的回滚预案执行。', 'note']]) {
    const r = await rpc('memory/save', { scopeId: 'local:desktop', content, kind })
    assert.ok(r?.ok, 'memory/save seed ok: ' + JSON.stringify(r?.error))
  }
  const proofText = 'Aurora 项目知识：回滚预案由运维团队负责执行，发布窗口为周五下午。'
  const up = await rpc('document/upload', { scopeId: 'local:desktop', filename: 'aurora-proof.txt', mimeType: 'text/plain', content: proofText })
  assert.ok(up?.ok, 'document/upload seed ok: ' + JSON.stringify(up?.error))
  findings.push('seed-ok')

  // ---- Overview ----
  await goto('overview')
  let t = await text()
  assert.ok(/总览/.test(t) && /运行状态/.test(t) && /存储健康/.test(t) && /上下文图谱/.test(t), 'overview display points')
  assert.ok(await page.locator('.ops-metric').count() >= 4, 'overview 4 metrics')
  findings.push('overview-ok'); await shot(page, '01-overview')

  // ---- Assistant ----
  await goto('assistant')
  assert.ok(await page.locator('.ops-assistant-panel').count() === 1, 'assistant panel')
  assert.ok(/想做点什么/.test(await text()), 'assistant empty state')
  findings.push('assistant-ok'); await shot(page, '02-assistant')

  // ---- Sources ----
  await goto('sources')
  t = await text()
  assert.ok(/来源/.test(t), 'sources heading')
  findings.push('sources-ok'); await shot(page, '03-sources')

  // ---- Knowledge: verify upload + search ----
  await goto('knowledge')
  t = await text()
  assert.ok(/知识/.test(t), 'knowledge heading')
  assert.ok(/aurora-proof/.test(await page.locator('.ops-embedded-page').innerText()), 'knowledge list shows uploaded doc')
  await page.waitForTimeout(300)
  const knowSearch = page.getByPlaceholder('输入内容进行语义检索')
  await knowSearch.fill('回滚预案')
  await page.getByRole('button', { name: '检索', exact: true }).click()
  await page.waitForTimeout(1000)
  findings.push('knowledge-search-ok'); await shot(page, '04-knowledge')

  // ---- Memory: verify seeded data + UI search ----
  await goto('memory')
  t = await text()
  assert.ok(/记忆/.test(t), 'memory heading')
  const memSearch = page.getByPlaceholder('搜索记忆或对象')
  await memSearch.fill('Aurora')
  await page.waitForTimeout(800)
  assert.ok(/Aurora/.test(await page.locator('.ops-embedded-page').innerText()), 'memory UI search shows seeded result')
  findings.push('memory-search-ok'); await shot(page, '05-memory')

  // ---- Tasks ----
  await goto('tasks')
  assert.ok(/任务/.test(await text()), 'tasks heading')
  findings.push('tasks-ok'); await shot(page, '06-tasks')

  // ---- Experiments ----
  await goto('experiments')
  assert.ok(/进化实验/.test(await text()), 'experiments heading')
  findings.push('experiments-ok'); await shot(page, '07-experiments')

  // ---- Evaluation ----
  await goto('evaluation')
  assert.ok(/评测/.test(await text()), 'evaluation heading')
  findings.push('evaluation-ok'); await shot(page, '08-evaluation')

  // ---- Decisions ----
  await goto('decisions')
  assert.ok(/通知与决定/.test(await text()), 'decisions heading')
  findings.push('decisions-ok'); await shot(page, '09-decisions')

  // ---- Privacy ----
  await goto('privacy')
  assert.ok(/隐私与审计/.test(await text()), 'privacy heading')
  findings.push('privacy-ok'); await shot(page, '10-privacy')

  // ---- Models ----
  await goto('models')
  assert.ok(/模型/.test(await text()), 'models heading')
  findings.push('models-ok'); await shot(page, '11-models')

  // ---- Settings: save preferences ----
  await goto('settings')
  assert.ok(/设备与设置/.test(await text()), 'settings heading')
  await page.locator('#ops-density').selectOption('compact')
  await page.getByRole('button', { name: '保存设置', exact: true }).click()
  await page.locator('span[role="status"]', { hasText: '设置已保存' }).first().waitFor({ timeout: 5000 })
  findings.push('settings-save-ok'); await shot(page, '12-settings')

  // ---- Command palette ----
  await page.keyboard.press('Meta+k')
  await page.locator('#ops-command-input').waitFor({ timeout: 5000 })
  await page.locator('#ops-command-input').fill('记忆')
  await page.waitForTimeout(300)
  assert.ok(await page.locator('.ops-command').count() >= 1, 'command palette filters')
  findings.push('command-palette-ok'); await shot(page, '13-command-palette')
  await page.keyboard.press('Escape')

  // ---- Runtime control: pause -> resume -> safeStop -> resume ----
  await goto('overview')
  await page.getByRole('button', { name: '全局暂停', exact: true }).click()
  await page.getByRole('button', { name: '确认全局暂停', exact: true }).waitFor({ timeout: 5000 })
  await page.waitForTimeout(450)
  await shot(page, '14-runtime-pause-dialog')
  await page.getByRole('button', { name: '确认全局暂停', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ops-control-strip')?.textContent?.includes('Paused'), undefined, { timeout: 8000 })
  findings.push('runtime-pause-ok')
  await page.getByRole('button', { name: '恢复运行', exact: true }).click()
  await page.getByRole('button', { name: '确认恢复运行', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ops-control-strip')?.textContent?.includes('Running'), undefined, { timeout: 8000 })
  findings.push('runtime-resume-ok')
  await page.getByRole('button', { name: '安全停止', exact: true }).click()
  await page.locator('#ops-control-confirmation').waitFor({ timeout: 5000 })
  await page.locator('#ops-control-confirmation').fill('安全停止')
  await page.waitForTimeout(450)
  await shot(page, '15-runtime-safestop-dialog')
  await page.getByRole('button', { name: '确认安全停止', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ops-control-strip')?.textContent?.includes('SafeStopped'), undefined, { timeout: 8000 })
  findings.push('runtime-safestop-ok')
  await page.getByRole('button', { name: '恢复运行', exact: true }).click()
  await page.getByRole('button', { name: '确认恢复运行', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ops-control-strip')?.textContent?.includes('Running'), undefined, { timeout: 8000 })
  findings.push('runtime-resume2-ok')

  assert.deepEqual(pageErrors, [], 'no page errors')
  assert.deepEqual(consoleErrors, [], 'no console errors')
  console.log(JSON.stringify({ ok: true, findings, shots, pageErrors, consoleErrors }, null, 1))
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e.message ?? e).slice(0, 400), findings, pageErrors, consoleErrors: consoleErrors.slice(0, 5) }, null, 1))
  process.exitCode = 1
} finally { await application?.close(); await rm(work, { recursive: true, force: true }) }
