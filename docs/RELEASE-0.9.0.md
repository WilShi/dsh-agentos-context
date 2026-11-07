# agentOS context 0.9.0 发布说明

日期：2026-11-07。基线：0.8.2。

## 本轮能力

### 检索与召回
- 全活动语料 BM25、英文轻词干、CJK bigram、相邻短语、日期/覆盖度/重要度/层级信号、RRF 多路融合与 MMR 去重。
- 词法、向量、旧 OpenContext、图证据、preferred 统一重排；scope 级缓存，写操作/过期/修订立即使缓存失效。
- 默认按 validFrom/validTo 与 expiresAt 过滤；新增 memory/invalidate 关闭事实有效期，不删除不可变历史。
- 工作区 working memory 可跨会话恢复；run 作用域仍严格隔离，sessionOnly 可显式限制。
- 自动召回默认 1600 token 预算、每条最多 600 字符，并选择查询相关段落；maxBytes 仍是硬上限。

### 自动捕获
- 无模型网关或提炼失败时不再把每个 prompt 原文写成 24 小时 working memory。
- 本地确定性提取：偏好/决定/约束/事实写 semantic，计划/结果写 episodic，只有明确临时状态写 working。
- “继续”“好的”“A”、纯标点、问候、无结构任务提示不写入；完整原文只保留在 source 中，密钥拦截不变。

### 嵌入与提炼配置
- 新增 auto/local/openai/gateway/off 提供器。
- OpenAI 兼容 POST /v1/embeddings，兼容旧企业 /bge/embeddings。
- 可选 Transformers.js 本地多语言嵌入（默认 Xenova/multilingual-e5-small）；安装不自动下载，allowModelDownloads 明确控制。
- 远程 HTTPS 必须 allowRemoteModels 或旧启动白名单；本机回环 HTTP 可配置；非回环明文 HTTP 永远拒绝。
- 设置页可写 provider、端点、本地模型、授权和召回预算；密钥仍按次从 credentials 读取。

### 迁移与可观测性
- 版本化 agentos-context-memory/v1 JSONL 导出；JSONL/JSON/Markdown 导入。
- dry-run 不写库；冲突策略 skip/reinforce/revise；导入不信任文件 scope，秘密内容拒绝。
- 工作台新增下载、文件导入、冲突预览和指标面板。
- 有界遥测：检索 p50/p95/max、零命中、通道、注入条目/token、捕获状态；不记录查询正文。

## 真实验证

### 回归与规模
- TypeScript strict typecheck：0 error。
- Node 测试与 Vitest 客户端测试：见最终发布门禁输出。
- 10,000 条真实 SQLite 记忆：插入约 3.9s；稳态查询 p95 约 15ms，首次全语料索引构建一次性约 4.6s；最老/最新召回、scope 隔离、修订与退役可见性均通过。

### LoCoMo 检索基准（不是答案准确率）

数据：官方 snap-research/locomo locomo10.json，sha256 79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4；10 段对话、272 条会话记忆、1,536 道 cat1–4 问题（cat5 默认排除）。每段对话隔离，判据为 gold evidence 所在 session 是否进入 top-k。

| 模式 | R@1 | R@3 | R@5 | R@10 | MRR@10 | miss@10 |
|---|---|---|---|---|---|---|
| 0.8.2 字面检索镜像 | 61.2% | 82.4% | 88.6% | 95.1% | 0.729 | 4.9% |
| harness BM25 参考 | 65.4% | 84.2% | 90.2% | 95.6% | 0.759 | 4.4% |
| **0.9.0 生产检索** | **68.8%** | **85.5%** | **91.0%** | **96.0%** | **0.782** | **4.0%** |

证据封装：原始 top-5 会话全文平均约 4,015 tokens/问；0.9.0 的相关片段 + token/字节双预算平均约 **320 tokens/问**（约 92% 降低）。这是同一召回结果的不同封装成本，不是答案质量提升证明。

复现：
```bash
node scripts/verify-retrieval-benchmark.mjs --modes legacy,bm25-reference,improved --label production-budgeted
npm run verify:memory-scale
```

结果：research/benchmarks/locomo-retrieval-production-budgeted-2026-11-07T08-04-34.json。

## 尚未证明 / 限制
- 上述数字是自有 harness 的会话级检索召回，不是 LoCoMo answer accuracy，也不能据此宣称超过所有开源记忆系统。
- multi-hop 与 open-domain 仍有明显改进空间；本地语义模型需要单独安装/下载后才可用。
- 自动语义冲突理解仍需要模型或人工审核；本轮提供显式失效 API 与候选冲突路径，不声称解决所有矛盾。
- 本地嵌入、文档 OCR、跨设备同步、多租户组织级 ACL 仍按各自限制处理。

## 升级与回滚
- 升级前备份 ~/.opencontext/agentos-context/context.db* 与 profile 配置。
- sidecar 采用增量 API/只读兼容，不重写旧 revision；安装后可用 JSONL 再导出一份。
- 回滚保留 sidecar 与旧 OpenContext 数据库；旧插件无法展示只存在于新 sidecar 的写入。
