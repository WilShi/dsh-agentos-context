# Context Logo — Codex 风格

## 标志：Orbit（轨道）
核心记忆点 + 环绕的开放上下文轨道 + 卫星节点。寓意「以自我为核心、上下文环绕连接」，贴合个人上下文/记忆/知识图谱产品。

## 设计语言（对齐 Codex）
- 几何、克制、单色，无渐变、无装饰、无阴影。
- 主色青绿 `#2F6F6A`（与控制台 --ops-accent 一致）。
- 深色侧栏上用浅青 `#7FB5B0`；应用图标青底白标。
- 标志用 `currentColor`，自动适配明暗。
- 圆角图标 tile rx≈22%（1024 画布 rx228）。

## 字标
`Context`，无衬线 600，letter-spacing -0.02em。深色底 `#F4F6F8`，浅色底 `#202927`。
tagline：个人上下文 · 受控自进化。

## 几何规格（viewBox 0 0 32 32）
- 轨道：circle cx16 cy16 r10，stroke 2，round cap，dasharray 50 13，rotate(-60)。
- 核心：circle cx16 cy16 r3 fill。
- 卫星：circle cx24.6 cy9.4 r2.5 fill。

## 资产
- context-mark.svg — 纯标志（青）。
- context-lockup-light.svg / context-lockup-dark.svg — 标志+字标。
- context-app-icon.svg — 应用图标（A · Orbit Depth 精致版）：Mac 规范 1024 画布内 824×824 连续圆角矩形居中（100px 透明边距，圆角≈185），青绿纵向渐变（顶 #35807A 底 #1D4B46）+ 加粗白色 Orbit 标志（弧 2.1/核心 3.1）+ 核心径向辉光 + 顶部高光 sheen。阴影由系统添加，不烘焙。与系统原生图标同尺寸（旧满铺 1024 偏大 24% 已修正）。
- context-app-icon-1024.png / -256.png / context-mark-128.png — 位图。

## 代码集成
- src-client/logo.tsx：LogoMark / LogoLockup（currentColor）。
- 控制台侧栏品牌区使用 LogoMark + Context 字标（operations-console.tsx）。
- 设计契约测试断言 LogoMark + <strong>Context</strong>。

## 备选变体（见 design-logo-exploration.png）
A Orbit（采用）/ B Constellation 星图 / C Spark 星芒 / D Vessel 容器。

## 待办（打包图标）
应用图标 SVG/PNG 已就绪；如需替换桌面 app  bundle 图标，需转 .icns（macOS）/.ico（Windows）并接入 electron 打包配置。