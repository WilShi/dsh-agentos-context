# agentOS context 0.10.3 发布说明

日期：2026-11-07。基线：0.10.2。

## 修复

- models RPC 返回 localEmbeddingCacheDir，设置页从运行时配置读取缓存目录，解决表单快照为空时无法回显的问题。
- 保留 volatile 配置、OpenAI 端点输入和本地模式状态文案。
