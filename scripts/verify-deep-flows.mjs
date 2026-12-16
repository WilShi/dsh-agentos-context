import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { _electron as electron } from '@playwright/test'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const exec = promisify(execFile)
const work = await mkdtemp(path.join(os.tmpdir(), 'agentos-deep-'))
const appDir = path.join(work, 'app'), home = path.join(work, 'home')
await mkdir(path.join(home, 'Documents'), { recursive: true })
await exec('ditto', ['-x', '-k', path.join(root, 'artifacts/desktop/darwin-arm64/AgentOS Context-darwin-arm64.zip'), appDir], { timeout: 120000 })
const executable = path.join(appDir, 'AgentOS Context.app', 'Contents', 'MacOS', 'AgentOS Context')
const findings = [], pageErrors = [], consoleErrors = []
let application
try {
  application = await electron.launch({ executablePath: executable, env: { ...process.env, AGENTOS_DESKTOP_SMOKE: '', AGENTOS_DESKTOP_DATA_DIR: path.join(work, 'data'), AGENTOS_RECOMMENDED_HOME: home, AGENTOS_DIRECTORY_PICKER_FIXTURE: path.join(home, 'Documents'), AGENTOS_RECOVERY_SECRET: Buffer.alloc(32, 19).toString('base64url'), ELECTRON_RUN_AS_NODE: '' }, timeout: 120000 })
  const page = await application.firstWindow()
  page.on('pageerror', e => pageErrors.push(String(e)))
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()) })
  await page.waitForSelector('.ops-primary-navigation', { timeout: 60000 })
  const rpc = (m, p) => page.evaluate(([mm, pp]) => window.agentosDesktop.rpc(mm, pp), [m, p])
  const goto = async id => { await page.locator('a[href="#operations/' + id + '"]').click(); await page.waitForURL(u => u.hash === '#operations/' + id); await page.waitForTimeout(600) }
  // grant
  await page.getByRole('button', { name: /Onboarding/u }).click(); await page.getByRole('dialog').waitFor()
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: '下一步', exact: true }).click()
  await page.locator('#directory-documents').waitFor()
  await page.getByRole('button', { name: '授权选中目录', exact: true }).click()
  await page.getByText('已授权', { exact: true }).waitFor(); await page.keyboard.press('Escape')
  // seed memory + doc
  const mem = await rpc('memory/save', { scopeId: 'local:desktop', content: '深测记忆：待停用的临时笔记。', kind: 'note' })
  assert.ok(mem?.ok, 'seed memory'); const memId = mem.value.item.id
  const doc = await rpc('document/upload', { scopeId: 'local:desktop', filename: 'deep-delete.txt', mimeType: 'text/plain', content: '深测知识：待删除的文档内容。' })
  assert.ok(doc?.ok, 'seed doc'); const docId = doc.value.item.documentId
  findings.push('seed-ok')
  // knowledge delete via UI
  await goto('knowledge')
  await page.waitForFunction(() => /deep-delete/.test(document.querySelector('.ops-embedded-page')?.textContent ?? ''), undefined, { timeout: 10000 })
  await page.locator('.ops-embedded-page button', { hasText: /^删除$/ }).first().click()
  await page.locator('button', { hasText: '确认删除' }).waitFor({ timeout: 5000 })
  await page.locator('button', { hasText: '确认删除' }).click()
  await page.waitForFunction(async () => { const r = await window.agentosDesktop.rpc('documents', { scopeId: 'local:desktop', limit: 50 }); return !(r.value.items ?? []).some(d => d.filename === 'deep-delete.txt') }, undefined, { timeout: 10000 })
  const afterDel = await rpc('documents', { scopeId: 'local:desktop', limit: 50 })
  assert.ok(!(afterDel.value.items ?? []).some(d => d.id === docId), 'knowledge deleted via UI')
  findings.push('knowledge-delete-ui-ok')
  // memory retire via UI (workbench)
  await goto('memory')
  await page.getByPlaceholder('搜索记忆或对象').fill('待停用')
  await page.waitForTimeout(700)
  await page.locator('[class*="memoryCard"]', { hasText: '待停用的临时笔记' }).first().click()
  await page.locator('[role="dialog"] button', { hasText: /停止召回/ }).waitFor({ timeout: 5000 })
  await page.locator('[role="dialog"] button', { hasText: /停止召回/ }).click()
  await page.waitForTimeout(600)
  const reasonBox = page.locator('[role="dialog"] textarea').last()
  await reasonBox.fill('深测：停用临时笔记')
  await page.locator('[role="dialog"] button', { hasText: /^确认$/ }).click()
  await page.waitForFunction(async (id) => { const r = await window.agentosDesktop.rpc('memory', { scopeId: 'local:desktop', id }); return r.value?.item?.lifecycle === 'retired' }, memId, { timeout: 10000 })
  findings.push('memory-retire-ui-ok')
  // sources revoke via onboarding directory panel (same flow as console E2E)
  await page.getByRole('button', { name: /Onboarding/u }).click()
  await page.getByRole('dialog').waitFor()
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: '下一步', exact: true }).click()
  await page.locator('#directory-documents').waitFor()
  await page.getByRole('button', { name: '撤权', exact: true }).click()
  await page.getByRole('button', { name: '确认撤权', exact: true }).click()
  await page.getByText('已撤权', { exact: true }).waitFor({ timeout: 8000 })
  findings.push('sources-revoke-ui-ok')
  await page.keyboard.press('Escape')
  assert.deepEqual(pageErrors, []); assert.deepEqual(consoleErrors, [])
  console.log(JSON.stringify({ ok: true, findings, pageErrors, consoleErrors }, null, 1))
} catch (e) { console.log(JSON.stringify({ ok: false, error: String(e.message ?? e).slice(0, 350), findings, pageErrors, consoleErrors: consoleErrors.slice(0,3) }, null, 1)); process.exitCode = 1 }
finally { await application?.close(); await rm(work, { recursive: true, force: true }) }
