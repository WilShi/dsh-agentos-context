# agentOS context 0.12.0 发布说明

日期：2026-11-09。基线：0.11.0。

## M2 冲突生命周期与审核

- 新增 memoryState：current/candidate/disputed/superseded/expired/retired/refuted/future/frozen。
- disputed = active + contested，默认不进入当前召回；superseded = retired + supersededBy，保留历史。
- 支持 confirm/dispute/supersede/reject/restore 审核动作，全部创建可审计 revision，支持回滚。
- memory/review 认证 RPC、memory_review 公共工具和 workbench 审核入口。
- memory_search 支持 includeDisputed/includeHistorical，默认仍不混入当前事实。
- 修复 disputed 与默认缓存隔离、review bridge 输入校验和替代 ID 验证。
- 中英文审核文案与 UI 测试通过。

## 验证

- 冲突生命周期、历史检索、公共工具、RPC、审核 UI 和全部回归通过。
- 全部修改仅在源码和隔离环境验收，不更新 desktop。

## 下一步

- M3：实体消解、时间关系、Observations 和后台自动巩固。
