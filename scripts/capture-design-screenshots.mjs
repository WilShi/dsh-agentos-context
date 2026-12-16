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
const work = await mkdtemp(path.join(os.tmpdir(), 'agentos-design-shot-'))
const appDir = path.join(work, 'app'), home = path.join(work, 'home')
await mkdir(path.join(home, 'Documents'), { recursive: true })
await exec('ditto', ['-x', '-k', path.join(root, 'artifacts/desktop/darwin-arm64/AgentOS Context-darwin-arm64.zip'), appDir], { timeout: 120000 })
const server = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c)
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
  res.setHeader('content-type', 'application/json')
  if (req.url === '/models') { res.end(JSON.stringify({ data: [{ id: 'kimi-k3' }] })); return }
  if (req.url === '/chat/completions') {
    const hasTool = (body.messages ?? []).some(m => m.role === 'tool')
    if (hasTool) { res.end(JSON.stringify({ choices: [{ message: { content: '系统当前 Running，存储健康。我建议把「用户偏好简洁回答」记为待核对候选，请确认。' } }] })); return }
    res.end(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ function: { name: 'runtime_get', arguments: '{}' } }, { function: { name: 'memory_save', arguments: JSON.stringify({ content: '用户偏好简洁回答', kind: 'preference' }) } }] } }] }))
    return
  }
  res.statusCode = 404; res.end('{}')
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const base = 'http://127.0.0.1:' + server.address().port
let app
try {
  app = await electron.launch({ executablePath: path.join(appDir, 'AgentOS Context.app', 'Contents', 'MacOS', 'AgentOS Context'), env: { ...process.env, AGENTOS_DESKTOP_DATA_DIR: path.join(work, 'data'), AGENTOS_RECOMMENDED_HOME: home, AGENTOS_DIRECTORY_PICKER_FIXTURE: path.join(home, 'Documents'), AGENTOS_RECOVERY_SECRET: Buffer.alloc(32, 19).toString('base64url'), OPENCONTEXT_DSH_DISTILL_BASE_URL: base, OPENCONTEXT_DSH_EMBEDDING_BASE_URL: base, OPENCONTEXT_DSH_DISTILL_MODEL: 'kimi-k3', OPENCONTEXT_DSH_ANSWER_MODEL: 'kimi-k3', OPENCONTEXT_DSH_EMBEDDING_PROVIDER: 'off', AGENTOS_CONTEXT_API_KEY: 'shot-key', AGENTOS_CONTEXT_ALLOW_REMOTE_MODELS: '1', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', ELECTRON_RUN_AS_NODE: '' }, timeout: 120000 })
  const page = await app.firstWindow()
  await page.waitForSelector('.ops-primary-navigation', { timeout: 60000 })
  await page.locator('a[href="#operations/overview"]').click()
  await page.waitForURL(u => u.hash === '#operations/overview')
  await page.waitForTimeout(700)
  await page.screenshot({ path: '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/design-overview.png', fullPage: true })
  await page.locator('a[href="#operations/assistant"]').click()
  await page.waitForURL(u => u.hash === '#operations/assistant')
  await page.locator('.ops-assistant-panel').waitFor()
  await page.waitForTimeout(700)
  await page.screenshot({ path: '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/design-assistant-empty.png', fullPage: true })
  await page.locator('.ops-assistant-input input').fill('系统状态如何？顺便记住我喜欢简洁回答')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ops-assistant-proposal') || document.querySelector('.ops-assistant-bot') || document.querySelector('.ops-inline-error'), undefined, { timeout: 20000 })
  await page.waitForTimeout(700)
  const state = await page.evaluate(() => ({ proposal: !!document.querySelector('.ops-assistant-proposal'), bot: document.querySelector('.ops-assistant-bot')?.textContent?.slice(0, 120), error: document.querySelector('.ops-inline-error')?.textContent?.slice(0, 160) }))
  await page.screenshot({ path: '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/design-assistant-chat.png', fullPage: true })
  console.log(JSON.stringify({ ok: true, state }))
} catch (e) { console.log(JSON.stringify({ ok: false, error: String(e.message ?? e).slice(0, 300) })); process.exitCode = 1 }
finally { await app?.close(); await new Promise(r => server.close(r)); await rm(work, { recursive: true, force: true }) }
