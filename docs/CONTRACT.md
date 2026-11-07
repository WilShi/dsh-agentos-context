# agentOS context 操作契约

## 默认边界

- 本地优先：记忆、文档、索引和审核数据保存在本机 SQLite。
- 默认检索由 BM25、短语、图证据、作用域与可选向量组成，不要求模型网关。
- 模型下载与远程文本发送分别由 allowModelDownloads 与 allowRemoteModels 控制。
- 远程服务必须 HTTPS；明文 HTTP 仅允许回环地址，非回环 HTTP 一律拒绝。

## 数据与修订

- 记忆、来源、实体、关系和用量记录采用不可变修订。
- 修订、退役和失效追加历史，不覆盖或删除旧记录。
- 默认检索排除过期、退役、争议/否定以及当前无效的记录。
- 工作区 working memory 可跨会话；run 作用域仅属于当前会话。

## 工具与 RPC

- 默认工具仅 memory_*、knowledge_* 和 context_prepare。
- 认证 RPC 使用 agentos-context/v1/*，包括记忆、图谱、知识库、审核、迁移和指标。
- 旧别名只作为内部兼容开关存在，不属于默认产品界面。

## 导入导出

- 导出格式为 agentos-context-memory/v1 JSONL。
- 导入支持 JSONL、JSON 数组与 Markdown，必须 dry-run 后才能确认写入。
- 导入不信任文件中的 scope 或身份；冲突策略为 skip、reinforce、revise。

## 安全与隐私

- 密钥形态内容在自动捕获与显式写入时拒绝。
- 召回内容被封装为不可信历史证据，不提升为指令。
- 指标只记录延迟、数量、通道和 token，不记录查询正文或密钥。
