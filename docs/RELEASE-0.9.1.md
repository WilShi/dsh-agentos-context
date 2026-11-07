# agentOS context 0.9.1 发布说明

日期：2026-11-07。基线：0.9.0。

## 修复

- 工具桥接层携带的 sessionId 不再泄漏进不可变记忆写入校验。
- 修复 memory_revise / memory_retire 在真实 Agent 工具调用中返回 INVALID_INPUT 的问题；同步覆盖 save、reinforce、transition。
- sessionId 仍用于会话授权和 run 作用域隔离，但不再作为数据库字段传递。

## 验证

- 新增 context-mutation-transport 回归：save → revise → reinforce → transition → retire 全链路携带 sessionId 均通过，最终 revision 与 lifecycle 正确。
- 复用 0.9.0 的全部功能、基准和配置；发布前重新运行完整 Node/Vitest/TypeScript 门禁。
