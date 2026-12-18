import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { _electron as electron } from '@playwright/test'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const exec = promisify(execFile)
const work = await mkdtemp(path.join(os.tmpdir(), 'agentos-demo-layers-'))
const appDir = path.join(work, 'app'), home = path.join(work, 'home')
await mkdir(path.join(home, 'Documents'), { recursive: true })
await exec('ditto', ['-x', '-k', path.join(root, 'artifacts/desktop/darwin-arm64/AgentOS Context-darwin-arm64.zip'), appDir], { timeout: 120000 })
const executable = path.join(appDir, 'AgentOS Context.app', 'Contents', 'MacOS', 'AgentOS Context')
const R = '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/'
const DOC = 'Aurora 项目的发布窗口定在周五下午。回滚预案由运维团队负责执行，发布前必须完成回归测试。密钥轮换每季度一次，遵循最小权限原则。若回归失败则自动触发回滚并通知值班人员。发布检查清单包含数据库迁移、配置核对与灰度放量三个步骤。'.repeat(4)
const out = { ok: false }
let application
try {
  application = await electron.launch({ executablePath: executable, env: { ...process.env, AGENTOS_DESKTOP_SMOKE: '', AGENTOS_DESKTOP_DATA_DIR: path.join(work, 'data'), AGENTOS_RECOMMENDED_HOME: home, AGENTOS_DIRECTORY_PICKER_FIXTURE: path.join(home, 'Documents'), AGENTOS_RECOVERY_SECRET: Buffer.alloc(32, 19).toString('base64url'), ELECTRON_DISABLE_SECURITY_WARNINGS: '1', ELECTRON_RUN_AS_NODE: '' }, timeout: 120000 })
  const page = await application.firstWindow()
  await page.waitForSelector('.ops-primary-navigation', { timeout: 60000 })
  const rpc = (m, p) => page.evaluate(([mm, pp]) => window.agentosDesktop.rpc(mm, pp), [m, p])
  const up = await rpc('document/upload', { scopeId: 'local:desktop', filename: 'aurora-release.md', mimeType: 'text/markdown', content: DOC })
  const id = up.value.item.documentId
  const l0 = await rpc('document/layers', { scopeId: 'local:desktop', id, layer: 'L0' })
  const l1 = await rpc('document/layers', { scopeId: 'local:desktop', id, layer: 'L1' })
  const l2 = await rpc('document/layers', { scopeId: 'local:desktop', id, layer: 'L2' })
  out.layers = { L0: { chars: l0.value.text.length, text: l0.value.text }, L1: { chars: l1.value.text.length }, L2: { chars: l2.value.content.length, truncated: l2.value.truncated } }
  await page.locator('a[href="#operations/knowledge"]').click(); await page.waitForURL(u => u.hash === '#operations/knowledge'); await page.waitForTimeout(800)
  await page.getByRole('button', { name: /查看分块|查看/u }).first().click(); await page.waitForTimeout(800)
  out.abstractShown = await page.locator('[data-document-abstract]').count()
  await page.screenshot({ path: R + 'demo-layers-detail.png', fullPage: false })
  out.ok = true
} catch (e) { out.error = String(e && e.message || e).slice(0, 250) }
finally { await application?.close(); await rm(work, { recursive: true, force: true }) }
console.log(JSON.stringify(out, null, 2))