# agentOS context

本地优先的 Agent 长期记忆、混合检索与知识工作台。它把**记忆、文档知识、来源证据、有限本体和人工审核**放在同一个 DSH 原生界面中，默认不需要外部服务。

## 核心能力

- **离线混合检索**：BM25、英文轻词干、CJK bigram、相邻短语、图证据、RRF 融合和 MMR 去重；scope 级索引缓存。
- **本地语义向量**：内置 Transformers.js，默认 multilingual-e5-small（384 维），中文和英文记忆可以互相召回。模型只在明确允许时下载，缓存可配置。
- **标准模型端点（可选）**：也支持 OpenAI 兼容 /v1/embeddings；远程 HTTPS 与模型下载分别授权，拒绝非回环明文 HTTP。
- **自动记忆**：本地确定性提取偏好、决定、约束、事实、计划与结果；闲聊、确认语和无结构任务提示默认不入库。支持中文和英文，配置宿主模型后可进一步提炼并保留证据、置信度和推断标记。
- **证据窗口**：支持逐轮原文和前后各一轮上下文，保留人名、日期与逐字来源，降低整段会话的证据成本。
- **自动巩固**：实体归并、重复偏好/失败观察和程序性经验候选，后台只生成候选，保留来源与审计信息。
- **查询规划与证据质量**：中英文时间/冲突/程序性/多跳查询规划，答案引用支持率、未支持断言和同预算答案评测。
- **外部接入**：认证 SDK、文件/HTTP 连接器和真实模型答案评测入口，详见 [SDK 文档](docs/SDK.md)。
- **运维**：SQLite 完整性检查、WAL 备份、健康指标和固定备份目录，详见 [运维文档](docs/OPERATIONS.md)。
- **分层与分域**：working / episodic / semantic / procedural，run → agent → workspace → user → app → global；工作区短期记忆可跨会话恢复，run 仍严格隔离。
- **时间有效性**：validFrom / validTo 与过期时间参与默认检索；失效只新增修订，不删除历史。
- **知识库**：本地解析 TXT、DOCX、XLSX、PPTX、PDF、ODT、ODS、ODP、ODG、RTF、EPUB；不调用外部解析服务。
- **来源与审核**：不可变修订、来源 lineage、关系证据原文校验、pending → confirmed/rejected 人工审核；支持 disputed/superseded 冲突生命周期、历史检索与回滚。
- **迁移与指标**：JSONL / JSON / Markdown 导入导出、dry-run 冲突预览、检索延迟、零命中率、通道与注入 token 指标。

## 安装

```bash
dsh plugin --profile <name> add @wilshi/dsh-agentos-context
```

安装包包含本地嵌入和文档解析依赖，不再要求另行安装可选包。安装后重启 DSH。模型文件不会随包自动下载；在“设置 → 记忆 → 检索与嵌入”中选择本地模型并允许首次下载，或把模型缓存放到本机目录后直接使用。

## DSH 兼容性

| DSH 运行时 | 状态 |
| --- | --- |
| 0.4.0-rc.1 | 已实测：兼容性预检、插件加载、设置 → 记忆、记忆工作台、会话 Memory 视图、检索设置保存、memory save/search RPC（Node 24） |
| 0.3.0-rc.2 | 支持（上一基线） |
| 0.2.2-rc.5 | 支持（保留旧版 Conversation 视图切换路径） |

`engines.dsh` 范围为 `>=0.2.1-rc.5 <0.5.0-0`；`@deepseek-ai/dsh-tools` peer 使用同一范围。DSH 0.4 把 `MessageSourceMap` 等 LLM 映射表条目合并到 `@deepseek-ai/dsh-llm/types`，插件已在该入口声明 `agentos-context` 来源。0.3.0 的 Conversation View focus 是带 `kind` 的 `ConversationFocus`；旧切换调用被忽略时，Memory 视图通过会话视图标签条返回 Chat。客户端仍按旧名注入关联服务 `remote.credentials`（DSH 0.4 会静默规范化为 `remote:credentials`），以保留 0.2/0.3 兼容。DSH 0.4.0-rc.1 要求 Node `^24.22.3 || >=26.13.1`；本地实测用 Node v24.24.0。

## 默认配置

默认即可使用 BM25 和图检索。推荐配置：

```yaml
- id: agentos-context
  config:
    embeddingProvider: local
    localEmbeddingModel: Xenova/multilingual-e5-small
    localEmbeddingCacheDir: /absolute/path/to/model-cache
    allowModelDownloads: false
    allowRemoteModels: false
    recallTokenBudget: 1600
    recallItemMaxChars: 600
```

- `embeddingProvider`：`auto` / `local` / `openai` / `off`。
- `localEmbeddingCacheDir`：本地模型缓存目录，可使用绝对路径。
- `allowModelDownloads`：是否允许首次下载模型，默认 `false`。
- `allowRemoteModels`：是否允许把选定文本和凭据发送到远程 HTTPS 模型服务，默认 `false`。
- `recallTokenBudget`：单次召回证据预算，默认 1600。
- `recallItemMaxChars`：单条相关片段字符上限，默认 600。
- `contextDbPath`：可选数据库路径；新安装默认 `~/.agentos-context/context.db`。

远程 OpenAI 兼容端点使用标准 `/v1/embeddings`，模型与密钥引用在设置页配置。凭据按次从 DSH credentials 读取，不写入文档或日志。

## 记忆工作台

“设置 → 记忆”提供：

1. **列表**：检索、分层筛选、修订、失效和退役。
2. **图谱**：2D / WebGL 3D、社区折叠、来源详情和人工审核。
3. **知识库**：上传、检索、分块检查、重建索引与删除。
4. **迁移与指标**：JSONL 导出、文件导入、冲突预览、延迟与注入成本。

默认工具只包含 `memory_*`、`knowledge_*` 和 `context_prepare`。另有面向旧会话的内部兼容开关，但不属于默认产品界面。

## 验证结果

### 回归与规模

- Node 测试、客户端 Vitest、strict TypeScript、构建与压缩包检查均纳入发布门禁。
- 10,000 条真实 SQLite 记忆：最老/最新召回、作用域隔离、修订与退役可见性均通过，稳态查询 p95 约 15 ms。

### LoCoMo 检索基准

官方 locomo10.json 的 10 段对话、272 条会话记忆、1,536 道 cat1–4 问题；衡量 gold evidence 所在 session 是否进入 top-k，**不是答案准确率**。

| 实现 | R@1 | R@3 | R@5 | R@10 | MRR@10 |
| --- | --- | --- | --- | --- | --- |
| 旧字面检索 | 61.2% | 82.4% | 88.6% | 95.1% | 0.729 |
| 当前生产检索 | **68.8%** | **85.5%** | **91.0%** | **96.0%** | **0.782** |

相关片段与预算封装平均约 **320 tokens/问**，而原始 top-5 会话全文约 4,015 tokens/问。基准脚本：

```bash
node scripts/verify-retrieval-benchmark.mjs --modes legacy,bm25-reference,improved
```

## 隐私边界

- 记忆和文档默认保存在本机。
- 模型下载与远程文本发送是两项独立授权。
- 非回环明文 HTTP 永远拒绝；远程服务必须 HTTPS。
- 密钥形态内容在自动捕获与显式写入时被拒绝，不进入模型网关或记忆库。
- 召回证据被标记为不可信历史材料，不会被提升为指令。

## 已知限制

- 多跳、开放域和自动矛盾理解仍需要模型或人工复核；本项目不声称在所有任务上超过其它方案。
- 扫描版 PDF 需要 OCR，当前不启用 OCR；旧二进制格式请先转换为 OOXML/ODF。
- 不提供组织级多租户 ACL、跨设备同步或通用 OWL 推理。
- 本地模型效果取决于模型与语料；向量只作为混合检索的一路信号。

## 许可

MIT。第三方归属与许可证见 `LICENSE.attribution` 和 `THIRD_PARTY_NOTICES.md`。
