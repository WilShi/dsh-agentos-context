import { mkdtemp, mkdir, cp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { _electron as electron } from '@playwright/test'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const exec = promisify(execFile)
const work = await mkdtemp(path.join(os.tmpdir(), 'agentos-real-'))
const appDir = path.join(work, 'app'), dataDir = path.join(work, 'data')
await mkdir(dataDir, { recursive: true })
await cp(path.join(os.homedir(), '.agentos-context/context.db'), path.join(dataDir, 'context.db'))
await exec('ditto', ['-x', '-k', path.join(root, 'artifacts/desktop/darwin-arm64/AgentOS Context-darwin-arm64.zip'), appDir], { timeout: 120000 })
const executable = path.join(appDir, 'AgentOS Context.app', 'Contents', 'MacOS', 'AgentOS Context')
const realHome = '/Users/wilson/Documents/Code'
const out = { ok: false, shots: [] }
let application
try {
  application = await electron.launch({ executablePath: executable, env: { ...process.env, AGENTOS_DESKTOP_SMOKE: '', AGENTOS_DESKTOP_DATA_DIR: dataDir, AGENTOS_DESKTOP_SCOPE: 'local:' + realHome, AGENTOS_RECOMMENDED_HOME: realHome, AGENTOS_DIRECTORY_PICKER_FIXTURE: realHome, AGENTOS_RECOVERY_SECRET: Buffer.alloc(32, 19).toString('base64url'), ELECTRON_DISABLE_SECURITY_WARNINGS: '1', ELECTRON_RUN_AS_NODE: '' }, timeout: 120000 })
  const page = await application.firstWindow()
  await page.waitForSelector('.ops-primary-navigation', { timeout: 60000 })
  const rpc = (m, p) => page.evaluate(([mm, pp]) => window.agentosDesktop.rpc(mm, pp), [m, p])
  const goto = async id => { await page.locator('a[href="#operations/' + id + '"]').click(); await page.waitForURL(u => u.hash === '#operations/' + id); await page.waitForTimeout(900) }
  const shot = async name => { const p = '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/real-' + name + '.png'; await page.screenshot({ path: p, fullPage: false }); out.shots.push(name) }
  const mem = await rpc('memories', { scopeId: 'local:' + realHome, limit: 5 })
  out.memoryCount = mem.ok ? (mem.value.total ?? (mem.value.items ?? []).length) : mem.error
  await goto('memory'); await page.waitForTimeout(700); await shot('memory')
  out.memoryUiText = (await page.locator('.ops-embedded-page').innerText()).slice(0, 200)
  await goto('overview'); await page.waitForTimeout(700); await shot('overview')
  await goto('knowledge'); await page.waitForTimeout(700); await shot('knowledge')
  out.ok = true
} catch (e) { out.error = String(e && e.message || e).slice(0, 300) }
finally { await application?.close(); await rm(work, { recursive: true, force: true }) }
console.log(JSON.stringify(out, null, 2))