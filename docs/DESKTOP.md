# 独立桌面控制台

## 构建与验证

```bash
npm install --prefix desktop
node scripts/desktop/build.mjs --target darwin-arm64 --out artifacts/desktop --smoke
```

`--smoke` 会启动真实 Electron 应用，加载渲染控制台，并通过 IPC 调用真实本地 RPC，验证运行状态、健康检查、记忆保存与检索。smoke 数据只写入临时目录，不读取用户数据。

## 安全边界

- 主窗口使用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`。
- 渲染进程只获得受限的 IPC bridge，不获得 Node.js 或任意文件系统能力。
- IPC 只接受当前主窗口 sender；没有公共 HTTP 监听端口。
- 顶层导航仅允许 `file:`，由 `will-navigate`/`will-frame-navigate` 阻止远程导航；真实 E2E 验证后 RPC 仍可用。
- smoke watchdog 有界可配置，构建超时 SIGTERM 后 5 秒 SIGKILL，不跳过 OCR。
- 本地宿主复用真实插件 RPC、scope、revision、健康检查与 writer，而不是静态演示数据。
- 默认数据目录为应用 userData/context；自动化验证可用 `AGENTOS_DESKTOP_DATA_DIR` 指定隔离目录。

## 已验证制品

- darwin-arm64：`artifacts/desktop/darwin-arm64/AgentOS Context-darwin-arm64.zip`
- SHA-256：`6df26f16dda8c9fc4106174ad1e5dc3237cb1200996630cd08ea9a94e4e552db`
- darwin-x64：`artifacts/desktop/darwin-x64/AgentOS Context-darwin-x64.zip`
- x64 SHA-256：`e30a70b61aa5447ced1559c81e1070266e7675027500d3471b98f0e20643e0a6`
- 真实 Electron smoke（arm64 与 x64）：Running、healthy、memoryFound=true、knowledgeFound=true、ocrFound=true；SQLite fallback、sqlite-vec asar 解包、知识上传/检索和原生 Vision OCR 通过。
- macOS 构建会编译 `desktop/native/vision-ocr.m`，原生识别器解包到 app.asar.unpacked，provider 在 Electron 下自动重写 asar 路径；非 macOS smoke 返回 ocrAvailable=false，不伪造 OCR。

## 结构验证

`node scripts/desktop/verify.mjs --target darwin-arm64` 会验证 Electron 可执行文件、better-sqlite3、sqlite-vec、app.asar 和制品摘要。结构验证不替代目标平台原生执行。

Windows Electron 目标已实际尝试，但 @electron/rebuild 因 node-gyp 不支持从 macOS 交叉编译源码而 Blocked，需要 Windows runner；未生成伪造 Windows 可执行包。

## 发布限制

当前构建是 **Unsigned Development Application**，不是签名的 DistributionRelease。macOS 签名、公证、staple、Windows 签名与对应原生 runner 仍需单独完成。Windows 目标可以交叉打包，但未在 Windows 上执行的应用不得声称原生通过。

Electron 使用 37.2.0，原生 better-sqlite3 通过 @electron/rebuild 重建到 Electron ABI；asar 中保留原生模块解包规则。officeparser 固定为与当前 Electron Node ABI 兼容的 8.0.0。

Electron 构建若缺少 `node:sqlite` binding，SQLite loader 会自动回退到 better-sqlite3，继续使用同一套 schema、事务和不可变触发器；普通 Node 仍使用 `node:sqlite`。smoke 会清除 Harness 可能设置的 `ELECTRON_RUN_AS_NODE`，确保启动真实应用。
