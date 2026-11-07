# agentOS context 0.10.0 发布说明

日期：2026-11-07。基线：0.9.2。

## 独立开源产品

- 公开加载 ID、配置命名空间、会话视图、API 路径和证据块统一为 agentOS 格式。
- 默认只注册 memory_*、knowledge_* 与 context_prepare；旧工具/命令别名改为内部 opt-in 兼容，不再出现在默认产品界面。
- 删除 fork/上游营销叙述、企业网关选项、部署专用模型 ID 与公司内配置说明。
- 默认嵌入模型改为标准公共模型；自动提炼不再硬编码部署专用模型清单。

## 默认可用

- @huggingface/transformers 与 officeparser 改为默认依赖，不再要求用户额外安装可选包。
- 新安装默认数据目录为 ~/.agentos-context/context.db；只有在新库不存在时才读取旧库作为兼容回退。
- 本地 BM25/RRF 检索、确定性本地捕获、跨会话 working memory、事实失效、JSONL/Markdown 迁移、token 预算和指标全部保留。

## 验证

- Node 306/306、Vitest 78/78、strict TypeScript、构建与压缩包检查通过。
- loader 组合验证：一个启用的 agentOS context 行，一个内部禁用的兼容行，34 条认证 RPC 路由。
- 本地模型真实生成 384 维向量；隔离数据库完成中文写入、英文向量召回。
- LoCoMo 会话级检索基准与 10k 规模结果见 0.9.0 发布说明；没有把这些结果表述为超过所有开源方案。
