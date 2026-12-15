# Personal Context / Self-Evolution v2

本仓库在原有 agentOS context 插件上增加了授权来源、证据知识库、图片/OCR、模型路由、运维控制台、持久化多设备同步与受控自进化组件。

## 授权来源

在 agentos-context 配置中加入明确的 sources。不要从未经确认的文档或模型输出自动添加来源。

```yaml
sources:
  - type: file
    root: /path/to/authorized/notes
    scope: local:notes
    mode: poll
    pollIntervalMs: 300000
  - type: rss
    url: https://example.com/feed.xml
    scope: local:research
    mode: poll
    pollIntervalMs: 900000
  - type: web
    url: https://example.com/docs
    scope: local:research
    mode: manual
  - type: github
    repo: owner/repository
    path: docs
    ref: main
    scope: local:research
    mode: poll
    pollIntervalMs: 900000
sourceAutoStart: true
sourcePollIntervalMs: 300000
```

- 文件来源使用 realpath 与 symlink 越界检查，支持排除规则。
- Web/RSS 检查 robots，GitHub 通过明确的仓库/路径/ref 访问；URL、请求头和清单不写入凭据。
- 每个修订进入不可变 EvidenceStore，再由 KnowledgeProjection 写入同一个 LibKnowledgeStore。
- revisionId ↔ knowledgeDocumentId 映射与游标持久化；重复执行、崩溃重放不会产生重复文档。
- 上传、删除、词法重索引和向量重索引均通过知识 LocalWriter 的准备/提交路径，scope/user ownership 在提交时校验，不依赖不存在的 commit 占位方法。
- 删除墓碑独立处理，来源撤权会生成派生清除计划；CAS 原文保留，知识派生内容按映射删除。
- 可用 node scripts/verify-built-sources-host.mjs 运行真实 Loader → 来源 → EvidenceStore → 知识检索闭环。

## 图片与 OCR

图片会保留为内容寻址证据，支持 PNG/JPEG/GIF/WebP/TIFF 的尺寸、页数、大小、CRC/EXIF 检查。

- 本地 OCR handler 通过宿主注入 ocrProviders 提供；独立桌面 macOS 已接入真实 Vision `VNRecognizeTextRequest`，合成图片、OCR 文本和原始图片血缘均已验证。
- 未配置本地 handler 时返回 OCR_UNAVAILABLE，保留图像但不伪造 OCR 文本或向量。
- 非 local provider 必须经过 ModelRouter、RoutePolicy/RouteGrant、数据边界和精确模型/版本/endpoint 校验；相同策略在重启和长跑中幂等续期，只有维度变化才递增撤销序列。DSH owner 与 legacy-direct 使用独立 principal 绑定，loopback 与 internet destination 按 effect 规范校验。
- 四种真实 Ark 模型均已通过真实健康、RouteGrant 和 grounded 引用验证；不同模型输出的解释性前缀通过最后 JSON 对象解析处理，不接受无证据回答。
- OCR 文本、bbox、页码、provider/model/version/generation 与来源血缘进入 EvidenceStore；KnowledgeProjection 可继续检索 OCR 文本。
- 密钥只通过宿主凭据引用解析，不写入配置、证据或日志。

## Obsidian 式知识工作台

现有 ContextWorkbench/ContextKnowledge/ContextGraph 已覆盖完整预览与工作流：当前/历史修订预览、原文 chunk、出链与反链、边证据、局部/全局图、来源与谱系、版本选择和 scope 隔离的保存视图。保存视图只保存 UI 状态，不写入记忆、关系或图事实。权限失败会显示错误，不伪装为空图。

验证：`knowledge-workbench-evidence.md`，2 个客户端测试文件、13/13 通过。

## 独立桌面控制台

独立 Electron 壳通过受限 IPC 复用真实本地 RPC，不开放公共 HTTP 端口。构建与 smoke 验证见 docs/DESKTOP.md。未签名桌面包仍属于开发发布，不等于厂商分发版本。

## 运维控制台

在 DSH 设置的 agentOS context 页面点击“打开运维控制台”。控制台复用当前 Connection RPC，没有第二套后端。

一级导航共 11 项：总览、来源、知识、记忆、任务、进化实验、评测、通知与决定、隐私与审计、模型、设备与设置。

- 全局暂停、恢复、安全停止使用 runtime/get / runtime/control，实际控制来源调度器、知识投影和 consolidator；状态写入 ctx_runtime_state，重启后保留 Paused/SafeStopped，不会自动重启后台组件。
- 真实 HostConnectionService、BrowserAuth 和 HTTP bridge 已通过 E2E：owner-only exact route、签名 cookie、幂等保存、非法 Host/篡改 cookie 拒绝，以及同端口重启后的会话恢复。
- 安全停止需要输入“安全停止”，所有控制带 expectedRevision。
- 来源连接、调度任务、E2EE 设备名册和模型健康来自真实 RPC；健康检查同时验证 context 与 knowledge SQLite 完整性，未接入能力显示未接入，不显示演示数据。
- 实验与决定来自持久化状态；候选暂停/恢复/回滚通过真实 EvolutionService 执行，提升只在服务端已有有效 RolloutProof 时执行，缺少证据会拒绝，客户端不能伪造灰度或晋升。
- 记忆/知识/图谱继续使用现有 ContextWorkbench 与 Obsidian 风格预览、反链、局部/全局图。

## 多设备与 E2EE

- 插件通过 MultiDeviceService 使用 PersistentMultiDeviceStore，将名册、RevocationLedger、SyncRecord/Head、版本向量/cursor、challenge 和 relay nonce 放入共享 LocalWriter 事务；首次签名当前 identity.roster，重启直接恢复已验证信任包。
- 同一 LocalWriter 命令可以同时提交领域写入、record/head/cursor、challenge 和 relay replay，崩溃后不会只推进 head。
- 过旧游标必须重新认证并全量重同步；同序号异摘要、重放、head 回滚、challenge/nonce 重放均拒绝。新设备世代恢复后已在真实 loopback TCP 多进程中验证重新加入、重启和撤权。
- Relay 使用 E2EE envelope 和外层元数据隐藏/长度分桶；IP、连接时序、流量模式和近似密文体积仍可能可见。
- RemoteConsoleServer 默认 loopback、只读，远程高风险写操作需要一次性再认证，并防止 CSRF、DNS rebinding、过期会话和嵌入。真实 listen() HTTP 已验证这些 loopback 边界，malformed JSON 返回 400 INVALID_INPUT。
- LocalRelease 永不通过 SyncEnvelope 激活到其他设备；跨设备可执行分发必须走独立 DistributionRelease。
- 本机灾难恢复备份动态包含记忆与 EvidenceStore tombstone 的连续 RevocationLedger；恢复包验证后可在隔离目录恢复并检索，向量库只作为可重建派生物。
- Live SQLite/WAL 不得位于云同步或网络目录；云端只接收已提交加密恢复对象。KeyVault 元数据加密与数据库内容加密分开报告，审计配额与 legal hold 在 ContextStore 事务中执行，详见 docs/STORAGE-POLICY.md。
- 文件名、长路径、Unicode/大小写、链接和只读目录策略见 docs/FILESYSTEM-POLICY.md。
- 来源内容信任、提示注入过滤、秘密拦截和偏好学习边界见 docs/CONTENT-TRUST.md。
- 恶意文档、压缩包和解析前沙盒限制见 docs/DOCUMENT-SANDBOX.md。
- 签名撤销 Feed、单调安装、重启高水位与 stale feed 语义见 docs/REVOCATION-FEED.md。
- DSH、CLI、MCP 共享入口与真实 stdio 验证见 docs/HARNESS.md。
- 真实 Electron 控制台 E2E、移动触控和截图证据见 docs/CONSOLE-E2E.md。
- 安装、升级、恢复、卸载和用户数据保留语义见 docs/LIFECYCLE.md。
- 用户、开发、安全、模型与运维完整指南见 docs/USER-GUIDE.md、DEVELOPER-GUIDE.md、SECURITY-MODEL.md、MODEL-OPERATIONS.md 和 OPERATIONS-RUNBOOK.md。
- 最终独立复核、P0/P1 修复和剩余 P2 边界见 docs/REMEDIATION.md。

## 受控自进化与 RSI

- EvolutionExperiment、KnownGoodRegistry、RolloutController 与 PersistentEvolutionStore 实现候选、同证据评测、灰度、晋升、回滚和决定审计。
- 可选 LocalHeuristicDriver 使用调用方冻结任务集计算真实基线/候选指标，驱动真实 EvolutionWorker 完成比较、灰度、晋升、回滚和重启去重；不声明隐藏集或 RSI 认证，详见 docs/EVOLUTION-DRIVER.md。
- 生产写入需要独立 EvolutionSignerVault。可通过 AGENTOS_EVOLUTION_SIGNER_SECRET 或宿主 OS keychain adapter 提供 32 字节存储 secret；没有安全来源时保持只读，不能复用设备私钥或生成明文私钥。
- 候选效果必须属于当前 Known-Good 基线；动态边、未知效果和超域效果拒绝，精确 CapabilityDeltaGrant 才允许人工扩域。
- 三类 rollout：只读流量、单设备写、冻结副本重放后原子切换。
- RSI 预注册、retained task family、公共 anchor、预算/futility 和独立认证分开保存；产品发布证据不等于 RSI 成功认证。
- P1-117 使用 SQLite 持久 EvaluationGrant 配额与 Outbox；PayloadABI 只接受 EvidenceRef 和声明模板，受信加载器校验原文哈希，候选不能直接发送任意字节，详见 docs/EVALUATION-ABI.md。
- P0-005/P0-011 使用本地加密隐藏包和真实签名 append-only 预注册；隐藏集只能本地 controlled boundary，详见 docs/HIDDEN-EVALUATION.md。
- 真实设备画像、SLO 和对标协议见 docs/BENCHMARKING.md；竞品未实测不宣称领先。
- 失败或不确定的 RSI 结果不能被展示为成功，也不阻断其他合格产品交付。

## 四平台构建

```sh
node scripts/cross-platform/build.mjs --target all --release-kind DevelopmentRelease
node scripts/cross-platform/verify.mjs --target darwin-arm64 --archive artifacts/cross-platform/darwin-arm64/artifacts/agentos-context-darwin-arm64.zip
node scripts/cross-platform/release-cli.mjs artifacts/cross-platform
```

当前本机 darwin-arm64 可真实构建、安装、升级和恢复。darwin-x64 已通过 Rosetta + 官方 x64 Node 的真实构建、安装、升级、恢复和 Electron smoke；win32-x64、win32-arm64 仍需对应原生 runner，不能复制本机二进制冒充。

当前同时提供 portable Node host probe 与真实 arm64/x64 Electron `.app`，但桌面应用仍是未签名开发版本，不是厂商签名的 OS 安装器。macOS 签名/公证/staple 和 Windows 签名需要厂商凭据；缺证据时 DistributionRelease 始终阻断。

## 验证

- npm test
- npm run typecheck
- npm run build
- npm run verify:release
- node --test tests/evolution-store.test.js tests/multi-device-store.test.js
- node --test tests/cross-platform-*.test.js
- node scripts/verify-built-sources-host.mjs

所有测试使用临时目录、合成设备、合成模型/OCR provider 和网络 mock；不读取真实用户数据库，不把测试模型健康、RSI 成功或四平台签名当作真实证据。
