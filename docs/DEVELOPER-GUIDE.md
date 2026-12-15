# 开发者指南

## 工作区

实现分支为 personal-context-v2，保留现有插件 memory/knowledge/context_prepare、scope、revision、tombstone、JSONL 和图谱兼容，不复制 SQLite 文件进行同步。

## 本地验证

```bash
npm ci
npm test
npm run typecheck
npm run build
npm run verify:release
```

verify:host 覆盖真实 DSH host、来源→知识检索、构建后 CLI、stdio MCP 和 Electron 控制台 E2E。verify:release 还执行答案质量、程序性记忆、连接器、客户端、打包和归档验证。

## 真实模型与性能

- scripts/verify-real-answer-quality.mjs 使用真实模型，需通过既有凭据注入，不写死 key。
- validation/harness/profile-and-slo.mjs 测量 100/1000/10000 记忆与知识文档、控制台和备份恢复。
- validation/harness/soak-remote-policy.mjs 运行 remoteBase 长跑。
- validation/harness/monitor-soak-resources.mjs --pid <pid> 独立采集 RSS、CPU、打开文件与趋势。

冷启动和 warmup 分开报告，协议见 [BENCHMARKING.md](BENCHMARKING.md)；Mem0、Zep、Letta 未实测不得写领先。

## 设计与 DAG

- system-design.md：证据、授权、同步、E2EE、Release/RSI 边界。
- implementation-plan.md：任务 DAG、依赖、NEG 负向用例和 G0–G6 门禁。
- validation/harness/validate-dag.py：检查环、悬空引用、必需边和 gate 传递闭包。

产品发布与 RSI 认证分离；synthetic restricted protocol evidence 不等于真实递归自进化。

## 发布

LocalRelease 仅当前 device/generation/architecture，不能跨设备同步或激活。DistributionRelease 需要四平台原生安装/升级/恢复、签名、厂商公证和最终摘要证据，当前开发包不宣称已具备。

提交前检查：npm run verify:release、scripts/verify-built-harness.mjs、scripts/verify-console-e2e.mjs、validation/reports 中的失败与 Pending 证据；最终复核见 [REMEDIATION.md](REMEDIATION.md)。
