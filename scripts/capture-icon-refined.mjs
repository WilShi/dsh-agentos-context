import { writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from '@playwright/test'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// Mac grid: 1024 canvas, 824 squircle centered (100 margin), radius ~185
const SQ = 'M100 285 C100 160 160 100 285 100 L739 100 C864 100 924 160 924 285 L924 739 C924 864 864 924 739 924 L285 924 C160 924 100 864 100 739 Z'
function icon(id, opts) {
  const { top, bottom, glow, ring, sheen } = opts
  let defs = '<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + top + '"/><stop offset="1" stop-color="' + bottom + '"/></linearGradient>'
  defs += '<radialGradient id="core" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#FFFFFF" stop-opacity="0.95"/><stop offset="0.55" stop-color="#FFFFFF" stop-opacity="0.35"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/></radialGradient>'
  defs += '<linearGradient id="sheen" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF" stop-opacity="' + (sheen ?? 0.14) + '"/><stop offset="0.45" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>'
  let body = '<path d="' + SQ + '" fill="url(#bg)"/>'
  if (glow) body += '<circle cx="512" cy="512" r="300" fill="url(#core)" opacity="' + glow + '"/>'
  body += '<path d="' + SQ + '" fill="url(#sheen)"/>'
  // Orbit mark centered, bold: scale 14.5 -> 464px, translate 280
  body += '<g transform="translate(280 280) scale(14.5)" fill="none">'
  if (ring) body += '<circle cx="16" cy="16" r="13.2" stroke="#FFFFFF" stroke-opacity="0.22" stroke-width="0.7"/>'
  body += '<circle cx="16" cy="16" r="10" stroke="#FFFFFF" stroke-width="2.1" stroke-linecap="round" stroke-dasharray="50 13" transform="rotate(-60 16 16)"/>'
  body += '<circle cx="16" cy="16" r="3.1" fill="#FFFFFF"/>'
  body += '<circle cx="24.6" cy="9.4" r="2.6" fill="#FFFFFF"/>'
  body += '</g>'
  return '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><defs>' + defs + '</defs>' + body + '</svg>'
}
const variants = {
  A: icon('A', { top: '#35807A', bottom: '#1D4B46', glow: 0.5, ring: false, sheen: 0.16 }),
  B: icon('B', { top: '#2F7A73', bottom: '#173F3B', glow: 0.4, ring: true, sheen: 0.12 }),
  C: icon('C', { top: '#3C8A80', bottom: '#1A4540', glow: 0.7, ring: false, sheen: 0.2 })
}
for (const [k, svg] of Object.entries(variants)) writeFileSync('/tmp/icon-' + k + '.svg', svg)
// old full-bleed for size comparison
const old = '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><rect width="1024" height="1024" rx="228" fill="#2F6F6A"/><g transform="translate(192 192) scale(20)" fill="none"><circle cx="16" cy="16" r="10" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-dasharray="50 13" transform="rotate(-60 16 16)"/><circle cx="16" cy="16" r="3" fill="#FFFFFF"/><circle cx="24.6" cy="9.4" r="2.5" fill="#FFFFFF"/></g></svg>'
writeFileSync('/tmp/icon-old.svg', old)
const cell = (svg, label, sub) => '<div class="cell"><div class="iconwrap">' + svg + '</div><strong>' + label + '</strong><small>' + sub + '</small></div>'
const html = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:#ECEEF0;font-family:-apple-system,"PingFang SC",sans-serif;padding:44px 48px;color:#202927}h1{font-size:22px;margin:0 0 4px}.sub{color:#6B7672;font-size:13px;margin:0 0 30px}.row{display:flex;gap:36px;align-items:flex-start;flex-wrap:wrap}.cell{display:flex;flex-direction:column;align-items:center;gap:10px;width:200px}.iconwrap{width:160px;height:160px;display:flex;align-items:center;justify-content:center}.iconwrap svg{width:160px;height:160px;filter:drop-shadow(0 6px 14px rgba(20,40,38,.28))}.cell strong{font-size:14px}.cell small{color:#6B7672;font-size:11px;text-align:center}.note{margin-top:34px;background:#fff;border-radius:12px;padding:18px 22px;font-size:13px;color:#3A4542;line-height:1.7;max-width:820px}</style></head><body>' +
'<h1>Context 应用图标 — 精致化 + Mac 规范</h1><p class="sub">左：旧满铺 1024（偏大、平涂单调）。右：824 squircle 居中（100 边距，符合 Mac 规范）+ 渐变深度 + 加粗发光标志 + 顶部高光。</p>' +
'<div class="row">' + cell(old, '旧版（问题）', '满铺 1024 · 偏大 24% · 平涂单调') + cell(variants.A, 'A · Orbit Depth', '渐变 + 发光核心 + 高光（推荐）') + cell(variants.B, 'B · Orbit Ring', '渐变 + 外环轨道层 + 高光') + cell(variants.C, 'C · Orbit Aurora', '更亮渐变 + 强辉光 + 高光') + '</div>' +
'<div class="note"><b>Mac 规范修正</b>：1024 画布内 824×824 连续圆角矩形居中（四周 100px 透明边距，圆角≈185），与系统原生图标同尺寸；阴影由系统添加，不烘焙进图标。<br><b>精致化</b>：青绿纵向渐变（顶亮底深）营造深度；Orbit 标志加粗（弧 2.1、核心 3.1）+ 核心径向辉光；顶部白色高光sheen；B 加一层淡外轨道环增加层次。保持 Codex 克制气质，不花哨。</div>' +
'</body></html>'
writeFileSync('/tmp/icon-design.html', html)
mkdirSync('/tmp/icon-design-app', { recursive: true })
writeFileSync('/tmp/icon-design-app/main.mjs', "import { app, BrowserWindow } from 'electron'\napp.whenReady().then(() => { const w = new BrowserWindow({ width: 1180, height: 760 }); w.loadFile('/tmp/icon-design.html') })\n")
writeFileSync('/tmp/icon-design-app/package.json', JSON.stringify({ name: 'icon-design', main: 'main.mjs' }))
const app = await electron.launch({ executablePath: path.join(root, 'desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'), args: ['/tmp/icon-design-app/main.mjs'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } })
const page = await app.firstWindow()
await page.waitForTimeout(800)
await page.screenshot({ path: '/Users/wilson/Documents/Code/personal-context-rsi-design/validation/reports/design-icon-refined.png', fullPage: true })
await app.close()
console.log(JSON.stringify({ ok: true }))