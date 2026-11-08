# agentOS context 0.10.12 发布说明

日期：2026-11-08。基线：0.10.11。

## 检索性能与正确性

- BM25 支持增量 upsert/remove，已有缓存不再因每次写入而全量重建。
- 启动时预热前 32 个 scope 的 BM25 索引，随后执行向量回填。
- 冷输入按 scope+id 和最新 revision 去重；旧 revision 不能覆盖新 revision。
- 退休/过期记录写入带 revision 的 scoped tombstone；同 revision 同内容为幂等，不同内容拒绝。
- 时间有效性在候选截断前过滤，避免大量过期高分记录挤出有效记录。
- scoped change version 检测其他写者，必要时自动刷新缓存。

## 验证

- 增量结果与全量重建一致；覆盖旧 revision、冷重复 ID、scope 隔离、首次新增、跨写者和 51 个过期高分候选。
- 10k 文档微基准：100 次增量更新约 14 ms，单次全量重建约 217 ms。
- 完整 Node/Vitest、TypeScript、构建与隔离 host 验收。

本版本只在隔离环境验证，未更新 desktop。
