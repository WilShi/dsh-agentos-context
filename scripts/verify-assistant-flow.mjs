import http from 'node:http'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { _electron as electron } from '@playwright/test'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const exec = promisify(execFile)
const chatCalls = []
const server = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c)
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
  res.setHeader('content-type', 'application/json')
  if (req.url === '/models') { res.end(JSON.stringify({ data: [{ id: 'test-model' }] })); return }
  if (req.url === '/chat/completions') {
    chatCalls.push(body)
    const hasToolResult = (body.messages ?? []).some(m => m.role === 'tool')
    if (hasToolResult) { res.end(JSON.stringify({ choices: [{ message: { content: '系统当前 Running，存储健康。我建议把「用户偏好简洁回答」记为待核对候选，请确认。' } }] })); return }
    res.end(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ function: { name: 'runtime_get', arguments: '{}' } }, { function: { name: 'ops_health', arguments: '{}' } }, { function: { name: 'memory_save', arguments: JSON.stringify({ content: '用户偏好简洁回答', kind: 'preference' }) } }] } }] }))
    return
  }
  res.statusCode = 404; res.end('{}')
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const base = 'http://127.0.0.1:' + server.address().port
const work = await mkdtemp(path.join(os.tmpdir(), 'agentos-assist-'))
const appDir = path.join(work, 'app'), home = path.join(work, 'home')
await mkdir(path.join(home, 'Documents'), { recursive: true })
await exec('ditto', ['-x', '-k', path.join(root, 'artifacts/desktop/darwin-arm64/AgentOS Context-darwin-arm64.zip'), appDir], { timeout: 120000 })
const executable = path.join(appDir, 'AgentOS Context.app', 'Contents', 'MacOS', 'AgentOS Context')
const R = '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/'
const out = { ok: false, shots: [], chatCalls: 0 }
let application
try {
  application = await electron.launch({ executablePath: executable, env: { ...process.env, AGENTOS_DESKTOP_SMOKE: '', AGENTOS_DESKTOP_DATA_DIR: path.join(work, 'data'), AGENTOS_RECOMMENDED_HOME: home, AGENTOS_DIRECTORY_PICKER_FIXTURE: path.join(home, 'Documents'), AGENTOS_DESKTOP_GATEWAY_URL: base, AGENTOS_DESKTOP_MODEL: 'test-model', AGENTOS_CONTEXT_API_KEY: 'test-key', AGENTOS_RECOVERY_SECRET: Buffer.alloc(32, 19).toString('base64url'), ELECTRON_DISABLE_SECURITY_WARNINGS: '1', ELECTRON_RUN_AS_NODE: '' }, timeout: 120000 })
  const page = await application.firstWindow()
  await page.waitForSelector('.ops-primary-navigation', { timeout: 60000 })
  await page.locator('a[href="#operations/assistant"]').click(); await page.waitForURL(u => u.hash === '#operations/assistant'); await page.waitForTimeout(700)
  const shot = async n => { await page.screenshot({ path: R + 'assist-' + n + '.png', fullPage: false }); out.shots.push(n) }
  await page.locator('.ops-assistant-input input, .ops-assistant-input textarea').first().fill('系统状态如何？顺便记住我喜欢简洁回答')
  await shot('01-input')
  await page.locator('.ops-assistant-input button[type=submit]').click()
  await page.locator('.ops-assistant-proposal').waitFor({ timeout: 30000 })
  await page.waitForTimeout(800); await shot('02-tools-proposal'); out.chatCalls = chatCalls.length
  out.proposalText = (await page.locator('.ops-assistant-proposal').innerText()).slice(0, 120)
  await page.locator('.ops-assistant-proposal button', { hasText: '确认执行' }).click()
  await page.waitForTimeout(1200); await shot('03-confirmed')
  out.listText = (await page.locator('.ops-assistant-list').innerText()).slice(0, 300)
  out.ok = chatCalls.length >= 2
} catch (e) { out.error = String(e && e.message || e).slice(0, 250) }
finally { await application?.close(); server.close(); await rm(work, { recursive: true, force: true }) }
console.log(JSON.stringify(out, null, 2))