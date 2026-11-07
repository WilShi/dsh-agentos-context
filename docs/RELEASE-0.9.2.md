# agentOS context 0.9.2 发布说明

日期：2026-11-07。基线：0.9.1。

## 修复

- 将 memory/invalidate、memory/export、memory/import、metrics 加入真实 Connection RPC 路由清单。
- 修复 service/switch 已实现但 host 返回 404 或 method does not match route 的问题。
- loader 组合验证更新为 34 条认证 RPC 路由；新增路由清单回归测试。

## 验证

- 在隔离 DSH host 中实际调用 metrics、save/get、export、import dry-run/reinforce、invalidate、retire，不再仅依赖模块单测。
- 复用 0.9.0 功能与检索基准、0.9.1 sessionId 写入修复；发布前重新运行完整门禁。
