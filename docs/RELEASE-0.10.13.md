# agentOS context 0.10.13 发布说明

日期：2026-11-08。基线：0.10.12。

## 最终增量索引修正

- 旧 tombstone 不得删除更高 revision；退休 tombstone 推进到本次生命周期 revision。
- 内部 replace 精确匹配 scope+id，不再让无 scope 的 upsert 通配删除其它 scope。
- 同 revision 仅在 content/lifecycle/expiry/kind/metadata 等完整语义一致时幂等；冲突显式 VERSION_CONFLICT。
- 冷输入同 revision 冲突也会拒绝，不再 first-wins。
- 冷启动使用 listMemoriesForExport 分页读取全部当前记忆，解除 500/20,000 的静默检索遗漏。
- 增加 501 条分页、跨写者、scope、stale tombstone 和完整 revision identity 回归。

本版本仍只在隔离环境验收，不更新 desktop。
