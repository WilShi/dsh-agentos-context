# 用户指南

## 安装

要求 Node.js >=22.19。开发版桌面 ZIP 不是签名/公证发布包；macOS 首次打开若被 Gatekeeper 拦截，需要在系统设置中明确允许，不能把开发版称为 DistributionRelease。

校验摘要：

```bash
shasum -a 256 "AgentOS Context-darwin-arm64.zip"
```

解压后启动应用。 portable host 包可用 Node 22 运行；本仓库测试使用合成数据，不读取用户数据库。

## DSH、CLI 与 MCP

- DSH：加载 @wilshi/dsh-agentos-context 插件，使用真实 Connection 路由。
- CLI：agentos-context memory_save、memory_search、memory_revise、memory_retire、knowledge_search、context_prepare、runtime_state、health。
- MCP：agentos-context-mcp 通过 stdio 暴露同名工具。

示例（合成文本）：

```bash
agentos-context memory_save '{"scopeId":"local","content":"Project atlas is green","kind":"fact"}'
agentos-context memory_search '{"scopeId":"local","query":"atlas"}'
agentos-context knowledge_search '{"scopeId":"local","query":"atlas","searchMode":"keyword"}'
agentos-context context_prepare '{"scopeId":"local","query":"atlas"}'
```

MCP stdio 配置示例：

```json
{"mcpServers":{"agentos-context":{"command":"agentos-context-mcp","env":{"AGENTOS_SCOPE_ID":"local","AGENTOS_AUTHORIZED_SCOPES":"local"}}}}
```

不要把 API key 写进配置、命令行、日志或记忆。

## 来源与配对

来源只读取明确授权的目录、网站、RSS、GitHub 或图片；来源文本是不可信证据，不是系统指令。设备配对通过控制台设备/设置与签名 roster 完成，拒绝未知设备、旧 roster、重放 nonce 和撤销设备。

## 授权与撤销

- scope、数据类别、目的地、模型、保留和预算都在授权边界内。
- 新权限、新外部目的地、不可逆动作和严重不可恢复故障才会打断。
- 撤销设备、模型提供商或候选后，旧 grant/feed 不得继续放行。

## 备份与恢复

在“隐私与审计”执行备份，恢复时使用完整恢复包和恢复秘密。不要把 SQLite 文件复制到另一台设备作为同步，也不要用整库覆盖完成回滚。

## 运行控制

Running、Paused、SafeStopped 来自服务端。全局暂停停止新后台工作；安全停止需要输入“安全停止”；恢复会重新检查状态与授权。控制失败保持原状态。

## 卸载

默认卸载保留用户数据、恢复包和版本历史，可重新安装。只有明确选择时才删除缓存；删除用户数据必须提供专用确认。普通删除不等于物理擦除，详见 [LIFECYCLE.md](LIFECYCLE.md)。

## 故障

数据库路径不可写、知识库损坏、模型不可用或远程策略过期时，系统进入降级/只读或 SafeStopped，不伪造健康。先查看 ops/health、runtime_state、source jobs 和恢复包完整性，再按 [OPERATIONS-RUNBOOK.md](OPERATIONS-RUNBOOK.md) 处理。
