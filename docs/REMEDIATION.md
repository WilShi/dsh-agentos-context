# 最终安全复核与修复

## 已完成的 P0/P1 修复

- CLI/MCP shebang、0755 执行位、真实直接执行和 npm 包/归档权限验证。
- DSH/CLI/MCP 核心保存、修订、导入、metadata 和 recallSummary 准入过滤；未知 origin fail-closed。
- 桌面 RPC 精确 allowlist，不能从 renderer 调用任意管理方法。
- LocalRelease 独立设备绑定、生命周期根路径/祖先链接检查、readState fail-closed、最小 smoke 环境、恢复原子替换。
- 独立撤销 signer/feed；空 feed 不新鲜；晋升实时检查撤销与序列。
- DistributionRelease 证据资格与最终分发分离；实际 ZIP/payload hash 复核，签名前 sync/distributable=false。
- ZIP 本地/中央文件名、标志、方法、大小、CRC 和数据边界一致性。
- 移动侧栏关闭时不可聚焦、可滚动，44×44px 触控目标。

## 本轮新增完成

- MCP resources/list/read/templates、capability negotiation、per-client 权限和临时状态隔离、完整快照分页、初始化生命周期、未知 tool 协议错误、异常脱敏、stdio 错误恢复与取消语义。
- 运维控制台恢复浅灰/墨绿/炭黑侧栏，补齐25个缺失结构类并统一嵌入式控件；真实桌面和移动 Electron 验收通过。

## 仍保持 Pending

- 二进制文档 Worker 级隔离已验证；OS 内核沙盒和其他平台原生隔离仍 Pending。
- 文件推荐目录、原生票据授权、持久化对账和 local-only 出口已验证；Windows ACL/UNC/security-scope/fd 沙盒和真实 SaaS 云处理与成本/隐私验证仍 Pending。独立云授权 RouteGrant、目的地/模型/摘要绑定及固定 provider 已通过，证据 cloud-grant-evidence.md、cloud-pin-final-release.log。remoteBase 单地址/双地址目的地和 tuning/health_check purpose 已修复，证据 real-remote-host-evidence.md、remote-destination-policy-tests-4.log。Electron 导航保护、构建回收和真实公开基准已通过，证据 desktop-navigation-evidence.md、public-benchmarks-real-chat-evidence.md；整体 DeepSeek 复审无确认P0/P1，符号答案边界硬化已完成，证据 answer-symbol-evidence.md。不安全算术启发式已撤回，v2/v3 仅作无效调试证据，保守字面支持保留，证据 unsafe-arithmetic-retraction.md。
- Windows 原生 runner、四平台签名/公证、真实双设备长稳、真实隐藏集 RSI。
- 24 小时完整功能和资源长稳窗口。

证据：validation/reports/remediation-evidence.md、mcp-hardening-evidence.md、file-access-evidence.md、mcp-final-release.log、mcp-final-decision-fresh.log、design-restoration.md、document-worker-release-final.log 与 document-worker-evidence.md。
