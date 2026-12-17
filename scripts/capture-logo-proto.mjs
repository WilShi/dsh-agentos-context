import { writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from '@playwright/test'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TEAL = '#2F6F6A', INK = '#202927', PAPER = '#F4F6F8'
const marks = {
  A: '<circle cx="16" cy="16" r="10" fill="none" stroke="CUR" stroke-width="2" stroke-linecap="round" stroke-dasharray="50 13" transform="rotate(-60 16 16)"/><circle cx="16" cy="16" r="3" fill="CUR"/><circle cx="24.6" cy="9.4" r="2.5" fill="CUR"/>',
  B: '<path d="M16 7 L8 24 L24 24 Z" fill="none" stroke="CUR" stroke-width="1.6" stroke-linejoin="round"/><circle cx="16" cy="7" r="2.6" fill="CUR"/><circle cx="8" cy="24" r="2.6" fill="CUR"/><circle cx="24" cy="24" r="2.6" fill="CUR"/><circle cx="16" cy="18" r="2" fill="CUR"/>',
  C: '<path d="M16 3 C17.2 11.5 20.5 14.8 29 16 C20.5 17.2 17.2 20.5 16 29 C14.8 20.5 11.5 17.2 3 16 C11.5 14.8 14.8 11.5 16 3 Z" fill="CUR"/>',
  D: '<rect x="5" y="5" width="22" height="22" rx="7" fill="none" stroke="CUR" stroke-width="2"/><circle cx="16" cy="16" r="3.4" fill="CUR"/>'
}
const names = { A: 'Orbit · 轨道', B: 'Constellation · 星图', C: 'Spark · 星芒', D: 'Vessel · 容器' }
const svg = (k, color, size) => '<svg width="' + size + '" height="' + size + '" viewBox="0 0 32 32">' + marks[k].replaceAll('CUR', color) + '</svg>'
const lockup = (k, color, text) => '<div class="lockup">' + svg(k, color, 30) + '<span style="color:' + text + '">Context</span></div>'
const tile = (k, bg, markColor) => '<div class="tile" style="background:' + bg + '">' + svg(k, markColor, 30) + '</div>'
let rows = ''
for (const k of ['A','B','C','D']) {
  rows += '<section class="row"><div class="rowhead"><span class="key">' + k + '</span><div><strong>' + names[k] + '</strong><small>' + (k==='A'?'核心记忆 + 环绕上下文轨道':k==='B'?'连接的知识节点 / 图谱':k==='C'?'Codex 式星芒 / 智能': '上下文容器 + 焦点') + '</small></div></div>'
  rows += '<div class="cell light">' + svg(k, TEAL, 64) + '</div>'
  rows += '<div class="cell light">' + lockup(k, TEAL, INK) + '</div>'
  rows += '<div class="cell dark">' + lockup(k, '#7FB5B0', '#F4F6F8') + '</div>'
  rows += '<div class="cell light">' + tile(k, TEAL, '#FFFFFF') + '</div>'
  rows += '<div class="cell dark">' + tile(k, '#2A3532', '#7FB5B0') + '</div>'
  rows += '</section>'
}
const html = '<!doctype html><html lang="zh"><head><meta charset="utf-8"><style>' +
'body{margin:0;background:#FFFFFF;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;color:#202927;padding:40px 48px}' +
'h1{font-size:22px;font-weight:600;margin:0 0 4px;letter-spacing:-0.01em}.sub{color:#6B7672;font-size:13px;margin:0 0 28px}' +
'.gridhead{display:grid;grid-template-columns:200px 120px 1fr 1fr 100px 100px;gap:16px;font-size:11px;color:#9AA5A1;font-weight:600;padding:0 0 10px;border-bottom:1px solid #E7EBE9;margin-bottom:8px}' +
'.row{display:grid;grid-template-columns:200px 120px 1fr 1fr 100px 100px;gap:16px;align-items:center;padding:18px 0;border-bottom:1px solid #E7EBE9}' +
'.rowhead{display:flex;gap:12px;align-items:center}.key{width:26px;height:26px;border-radius:8px;background:#EFF2F1;color:#2F6F6A;font-weight:600;display:flex;align-items:center;justify-content:center;font-size:13px;flex:none}' +
'.rowhead strong{font-size:14px;font-weight:600;display:block}.rowhead small{color:#6B7672;font-size:11px}' +
'.cell{display:flex;align-items:center;justify-content:center;border-radius:12px;height:88px}.cell.light{background:#F4F6F8}.cell.dark{background:#202927}' +
'.lockup{display:flex;align-items:center;gap:10px}.lockup span{font-size:21px;font-weight:600;letter-spacing:-0.02em}' +
'.tile{width:60px;height:60px;border-radius:16px;display:flex;align-items:center;justify-content:center}' +
'.hero{display:flex;gap:24px;align-items:center;background:#F4F6F8;border-radius:16px;padding:28px 32px;margin-bottom:32px}.hero .lockup span{font-size:30px}.hero .tag{color:#6B7672;font-size:13px;margin-top:6px}' +
'</style></head><body>' +
'<h1>Context — Logo 探索</h1><p class="sub">Codex 风格：几何 · 克制 · 单色青绿 #2F6F6A · 无渐变无装饰。推荐 A（Orbit）。</p>' +
'<div class="hero">' + svg('A', TEAL, 56) + '<div><div class="lockup">' + svg('A', TEAL, 30) + '<span style="color:' + INK + ';font-size:30px;font-weight:600;letter-spacing:-0.02em">Context</span></div><div class="tag">个人上下文 · 受控自进化 — agentOS</div></div></div>' +
'<div class="gridhead"><span>变体</span><span>标志</span><span>浅色字标</span><span>深色侧栏字标</span><span>图标·青</span><span>图标·深</span></div>' +
rows + '</body></html>'
writeFileSync('/tmp/logo-proto.html', html)
mkdirSync('/tmp/logo-proto-app', { recursive: true })
writeFileSync('/tmp/logo-proto-app/main.mjs', "import { app, BrowserWindow } from 'electron'\napp.whenReady().then(() => { const w = new BrowserWindow({ width: 1280, height: 1000 }); w.loadFile('/tmp/logo-proto.html') })\n")
writeFileSync('/tmp/logo-proto-app/package.json', JSON.stringify({ name: 'logo-proto', main: 'main.mjs' }))
const app = await electron.launch({ executablePath: path.join(root, 'desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'), args: ['/tmp/logo-proto-app/main.mjs'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } })
const page = await app.firstWindow()
await page.waitForTimeout(800)
await page.screenshot({ path: '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/design-logo-exploration.png', fullPage: true })
await app.close()
console.log(JSON.stringify({ ok: true }))