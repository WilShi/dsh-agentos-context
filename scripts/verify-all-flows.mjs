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
const work = await mkdtemp(path.join(os.tmpdir(), 'agentos-flows-'))
const appDir = path.join(work, 'app'), home = path.join(work, 'home')
await mkdir(path.join(home, 'Documents'), { recursive: true })
await writeFile(path.join(home, 'Documents', 'aurora-plan.md'), '# Aurora 发布预案\n回滚预案由运维团队负责执行，发布窗口为周五下午。\n密钥轮换每季度一次。')
await exec('ditto', ['-x', '-k', path.join(root, 'artifacts/desktop/darwin-arm64/AgentOS Context-darwin-arm64.zip'), appDir], { timeout: 120000 })
const executable = path.join(appDir, 'AgentOS Context.app', 'Contents', 'MacOS', 'AgentOS Context')
const R = '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/'
const findings = [], shots = [], pageErrors = [], consoleErrors = []
let application
try {
  application = await electron.launch({ executablePath: executable, env: { ...process.env, AGENTOS_DESKTOP_SMOKE: '', AGENTOS_DESKTOP_DATA_DIR: path.join(work, 'data'), AGENTOS_RECOMMENDED_HOME: home, AGENTOS_DIRECTORY_PICKER_FIXTURE: path.join(home, 'Documents'), AGENTOS_RECOVERY_SECRET: Buffer.alloc(32, 19).toString('base64url'), ELECTRON_DISABLE_SECURITY_WARNINGS: '1', ELECTRON_RUN_AS_NODE: '' }, timeout: 120000 })
  const page = await application.firstWindow()
  page.on('pageerror', e => pageErrors.push(String(e)))
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()) })
  await page.waitForSelector('.ops-primary-navigation', { timeout: 60000 })
  const rpc = (m, p) => page.evaluate(([mm, pp]) => window.agentosDesktop.rpc(mm, pp), [m, p])
  const goto = async id => { await page.locator('a[href="#operations/' + id + '"]').click(); await page.waitForURL(u => u.hash === '#operations/' + id); await page.waitForTimeout(700) }
  const shot = async name => { await page.screenshot({ path: R + 'flow-' + name + '.png', fullPage: false }); shots.push(name) }
  // onboarding grant
  await page.getByRole('button', { name: /Onboarding/u }).click()
  await page.getByRole('dialog').waitFor()
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: '下一步', exact: true }).click()
  await page.locator('#directory-documents').waitFor()
  await page.getByRole('button', { name: '授权选中目录', exact: true }).click()
  await page.getByText('已授权', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  findings.push('grant-ok')
  // rich seed
  for (const [content, kind] of [['项目 Aurora 的发布窗口定在周五下午。', 'note'], ['用户偏好简洁、直接的回答风格。', 'preference'], ['运维团队负责 Aurora 的回滚预案执行。', 'note'], ['Aurora 密钥轮换每季度一次。', 'outcome']]) { const r = await rpc('memory/save', { scopeId: 'local:desktop', content, kind }); assert.ok(r?.ok, 'seed ' + JSON.stringify(r?.error)) }
  for (const [filename, content] of [['aurora-plan.md', 'Aurora 发布预案：回滚由运维负责，发布窗口周五下午。'], ['security-policy.md', '安全策略：密钥轮换每季度一次，最小权限原则。']]) { const r = await rpc('document/upload', { scopeId: 'local:desktop', filename, mimeType: 'text/markdown', content }); assert.ok(r?.ok, 'doc ' + JSON.stringify(r?.error)) }
  findings.push('seed-ok')
  // overview + health refresh flow
  await goto('overview'); await shot('01-overview')
  await page.getByRole('button', { name: '刷新健康状态' }).click(); await page.waitForTimeout(600); await shot('02-overview-refreshed'); findings.push('overview-refresh-ok')
  // memory: save via UI + search + detail
  await goto('memory'); await shot('03-memory-list')
  await page.getByRole('button', { name: '记住一条' }).click(); await page.waitForTimeout(400)
  const memInput = page.locator('.ops-embedded-page textarea').first()
  await memInput.fill('用户喜欢深色模式与紧凑布局。'); await shot('04-memory-save-form')
  await page.locator('.ops-embedded-page button', { hasText: '确认' }).last().click(); await page.waitForTimeout(800); findings.push('memory-save-ui-ok')
  await page.getByPlaceholder('搜索记忆或对象').fill('Aurora'); await page.waitForTimeout(800); await shot('05-memory-search'); findings.push('memory-search-ok')
  await page.locator('[class*="memoryCard"]').first().click(); await page.waitForTimeout(600); await shot('06-memory-detail'); findings.push('memory-detail-ok')
  await page.keyboard.press('Escape'); await page.waitForTimeout(300)
  // knowledge: search + evidence
  await goto('knowledge'); await shot('07-knowledge')
  await page.getByPlaceholder('输入内容进行语义检索').fill('回滚'); await page.getByRole('button', { name: '检索', exact: true }).click(); await page.waitForTimeout(900); await shot('08-knowledge-search'); findings.push('knowledge-search-ok')
  // sources
  await goto('sources'); await shot('09-sources'); findings.push('sources-ok')
  // privacy: backup flow
  await goto('privacy'); await shot('10-privacy')
  const backupBtn = page.getByRole('button', { name: /创建备份|备份/u }).first()
  if (await backupBtn.count()) { await backupBtn.click(); await page.waitForTimeout(900); await shot('11-privacy-backup'); findings.push('privacy-backup-ok') }
  // settings: save preferences
  await goto('settings'); await shot('12-settings')
  const saveBtn = page.getByRole('button', { name: /保存/u }).first()
  if (await saveBtn.count()) { await saveBtn.click(); await page.waitForTimeout(600); await shot('13-settings-saved'); findings.push('settings-save-ok') }
  // remaining pages display
  for (const [id, name] of [['tasks', '14-tasks'], ['experiments', '15-experiments'], ['evaluation', '16-evaluation'], ['decisions', '17-decisions'], ['models', '18-models'], ['assistant', '19-assistant']]) { await goto(id); await shot(name); findings.push(id + '-ok') }
} catch (e) { findings.push('ERROR: ' + String(e && e.message || e).slice(0, 200)) }
finally { await application?.close(); await rm(work, { recursive: true, force: true }) }
console.log(JSON.stringify({ ok: !findings.some(f => f.startsWith('ERROR')), findings, shots, pageErrors, consoleErrors }, null, 2))