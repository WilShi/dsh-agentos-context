import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from '@playwright/test'
import { mkdirSync } from 'node:fs'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const css = readFileSync(path.join(root, 'src-client/operations-console.module.css'), 'utf8')
const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><style>${css}</style></head>
<body><div class="operations-console" data-motion="false">
<aside class="ops-sidebar"><div class="ops-brand"><div><strong>CONTEXT / RSI</strong><small>个人上下文 · 受控自进化</small></div></div>
<nav class="ops-primary-navigation">
<a class="ops-nav-link" href="#"><span class="ops-nav-symbol">览</span>总览</a>
<a class="ops-nav-link ops-nav-active" href="#"><span class="ops-nav-symbol">助</span>智能助手</a>
<a class="ops-nav-link" href="#"><span class="ops-nav-symbol">源</span>来源</a>
<a class="ops-nav-link" href="#"><span class="ops-nav-symbol">知</span>知识</a>
<a class="ops-nav-link" href="#"><span class="ops-nav-symbol">忆</span>记忆</a>
</nav><div class="ops-sidebar-footer"><p>12 个页面 · 数据来自已接入 API</p></div></aside>
<div class="ops-workspace"><div class="ops-topbar"><div class="ops-runtime-summary"><span class="ops-status ops-status-running"><span class="ops-status-dot"></span>Running</span><span class="ops-runtime-note">更新于 23:58</span></div></div>
<main class="ops-main"><div class="ops-page"><div class="ops-page-heading"><div><p class="ops-eyebrow">OPERATIONS / ASSISTANT</p><h1>智能助手</h1><p>用自然语言完成记忆/知识/状态操作。只读自动执行；写入与破坏性操作需确认。</p></div></div>
<section class="ops-panel ops-assistant-panel"><div class="ops-assistant-list">
<article class="ops-assistant-msg ops-assistant-user"><div class="ops-assistant-avatar">你</div><div class="ops-assistant-msg-body"><div class="ops-assistant-meta"><span class="ops-assistant-name">你</span></div><p>系统状态如何？顺便记住我喜欢简洁回答</p></div></article>
<article class="ops-assistant-msg ops-assistant-bot"><div class="ops-assistant-avatar">✦</div><div class="ops-assistant-msg-body"><div class="ops-assistant-meta"><span class="ops-assistant-name">智能助手</span><span class="ops-assistant-model">kimi-k3</span></div><p>系统当前 Running，存储健康（sqlite，完整性通过）。我建议把「用户偏好简洁回答」记为待核对候选，请确认。</p><div class="ops-assistant-tools"><span class="ops-assistant-tool">runtime_get</span><span class="ops-assistant-tool">ops_health</span></div></div></article>
<div class="ops-assistant-typing"><div class="ops-assistant-avatar">✦</div><div class="ops-assistant-typing-bubble"><span class="ops-assistant-dot"></span><span class="ops-assistant-dot"></span><span class="ops-assistant-dot"></span></div></div>
</div>
<p class="ops-assistant-notice">✓ 已执行：读取运行状态</p>
<div class="ops-assistant-proposal"><h2><span>✎</span> 待确认 · 记住一条新记忆（生成待核对候选）</h2><p class="ops-mono">memory_save · {"content":"用户偏好简洁回答","kind":"preference"}</p><div class="ops-action-row"><button class="ops-button ops-button-primary">确认执行</button><button class="ops-button">拒绝</button></div></div>
<div class="ops-assistant-composer"><form class="ops-assistant-input"><input placeholder="输入请求，回车发送…" value=""><button class="ops-button ops-button-primary">发送</button></form><div class="ops-tag-list ops-assistant-suggestions"><button class="ops-badge ops-assistant-suggestion">系统状态如何？</button><button class="ops-badge ops-assistant-suggestion">搜索我的记忆</button><button class="ops-badge ops-assistant-suggestion">列出已授权来源</button></div></div>
</section></div></main></div></div></body></html>`
writeFileSync('/tmp/assistant-chat-proto.html', html)
mkdirSync('/tmp/chat-proto-app', { recursive: true })
writeFileSync('/tmp/chat-proto-app/main.mjs', "import { app, BrowserWindow } from 'electron'\napp.whenReady().then(() => { const w = new BrowserWindow({ width: 1440, height: 1000 }); w.loadFile('/tmp/assistant-chat-proto.html') })\n")
writeFileSync('/tmp/chat-proto-app/package.json', JSON.stringify({ name: 'chat-proto', main: 'main.mjs' }))
const app = await electron.launch({ executablePath: path.join(root, 'desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'), args: ['/tmp/chat-proto-app/main.mjs'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } })
const page = await app.firstWindow()
await page.waitForTimeout(900)
await page.screenshot({ path: '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/design-assistant-chat.png', fullPage: true })
await app.close()
console.log(JSON.stringify({ ok: true }))
