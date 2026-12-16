# agentOS context 0.19.0 发布说明

日期：2026-12-16。基线：personal-context-v2 分支（个人上下文、来源证据、运维控制台、上下文助手等用户更新）+ DSH 0.3 适配合并（0.18.0）。

## DSH 0.3.0-rc.3 适配

- 在 personal-context-v2 最新代码上合并 0.18.0 的 DSH 0.3 适配：`engines.dsh` / `@deepseek-ai/dsh-tools` peer 放宽到 `>=0.2.1-rc.5 <0.4.0-0`，移除已删除的 `@deepseek-ai/dsh-client-ui-settings-plugins` 客户端引用，保留 Conversation Focus 双轨修复（Memory 视图“返回对话”）。
- 0.3.0-rc.3 对比 rc.2 的实际源码改动集中在 CUA / ui-approval / ui-user-questions 及文档（均为增量），未发现本插件使用的 API 被移除或改签名；无需额外代码改造。
- 0.3.0-rc.3 隔离实测：`--dump-config` 无本插件 skip/disable；`listPlugins` 中 `include:agentos-context` = `enabled:true, fiberPhase:"active"`；设置 → 记忆页面正常渲染，浏览器 console 0 error。
- 0.2.2-rc.5 旧路径保持兼容。

## personal-context-v2 用户更新

- 含 personal context / 受控自进化系统、来源与证据知识库、图片/OCR、模型路由、运维控制台、多设备 E2EE、上下文助手等此前分支提交（d88c168…7da1fad）。
