# agentOS context 0.10.4 发布说明

日期：2026-11-07。基线：0.10.3。

## 高优先级修复

- 知识库增加 node:sqlite 回退，避免 better-sqlite3 ABI 不匹配导致 STORE_UNAVAILABLE。
- 导出改为 latest-only、分页完整导出，旧多 revision 备份导入不再激活旧历史。
- provider 动态重建：off 立即停止远程调用，模型/cache 修改后不再复用旧实例；query embedding 有界缓存。
- 历史记忆支持异步 backfill/reindex，模型切换不再只影响新写入。
- 确认语、角色 prompt 与短噪声查询被过滤；validity 过滤同时作用于列表和搜索。
- 导入预览绑定文件 hash/strategy/scope，异步过期结果丢弃，修复哈希时序竞态。
- OpenAI endpoint 规范化、embeddingModel 默认值统一、legacy aliases 改为 restart-only。
- memory_save 支持 kind/layer/importance/validity/idempotency/entityIds；revise/retire 支持 expectedRevision。
- 增加保守的本地本体候选提取，明确项目/服务与依赖关系仍待人工审核。

## 验证

- Node 321/321、Vitest 84/84、strict TypeScript、构建与压缩包检查通过。
- 内置 SQLite 回退上传/检索/删除、动态 provider off、模型/cache 重建、向量 backfill、噪声过滤、500+ 导出、公共写入 API 均有回归。
- int8 multilingual-e5-small 已实际下载并返回 384 维向量。
