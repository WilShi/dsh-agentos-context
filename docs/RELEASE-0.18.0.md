# agentOS context 0.18.0 发布说明

日期：2026-12-16。基线：0.17.2。

## DSH 0.3.0-rc.2 适配

- 兼容性声明：`engines.dsh` 设为 `>=0.2.1-rc.5 <0.4.0-0`，并把 `@deepseek-ai/dsh-tools` peer 同步放宽到同一范围；0.3.0-rc.2 兼容性预检可通过，不再跳过本 bundle。
- 移除 DSH 0.3.0 已删除的 `@deepseek-ai/dsh-client-ui-settings-plugins`：`dsh.client.inject`、client 类型 import 和 ambient module 声明一并去掉。
- 适配 0.3.0 Conversation View 的 `openView(view, focus)` 契约：0.3.0 的 focus 是带 `kind` 的 `ConversationFocus`，且 Chat 不接受任何 focus kind。Memory 视图的“返回对话”先调用 0.2.x 的 `openView('chat', 'agentos-context')`；若 0.3.0 没有切换视图，则通过会话视图标签条选择 Chat。0.2.2-rc.5 旧路径保持不变。
- 兼容范围：保留 0.2.2-rc.5 行为；0.3.0-rc.2 隔离环境实测 `listPlugins` 中 `include:agentos-context` 为 `enabled:true, fiberPhase:"active"`，设置 → 记忆、记忆工作台、会话 Memory 视图、检索设置保存均正常，浏览器 console 0 error。
