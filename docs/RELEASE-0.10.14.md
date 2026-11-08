# agentOS context 0.10.14 发布说明

日期：2026-11-08。基线：0.10.13。

## 最终一致性修复

- revision identity 纳入 recordedAt/timestamp、sourceId/source，避免同 revision 的 recency 或 provenance 静默变化。
- 冷加载与增量更新统一 membership：lifecycle=active 的记录进入索引，时间有效性仍在查询时过滤。
- candidate/retired 记录通过 scoped tombstone 移除；validFrom 到期后无需全量重建即可自动参与召回。
- 新增 warm/cold 精确 BM25 分数一致性与未来生效测试。

本版本仍只在隔离环境验收，不更新 desktop。
