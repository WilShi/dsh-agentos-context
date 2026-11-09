# agentOS context 0.13.0 发布说明

日期：2026-11-09。基线：0.12.0。

## M3 图谱与自动巩固

- 实体归一化：按名称与共享别名归并，复用 mergeEntities、redirect 和关系改写。
- Observations：重复偏好、决定、结果和失败模式生成候选，保留 derivedFrom、来源、语言、置信度、幂等键。
- 后台 consolidation worker：实体归并、观察生成、队列上限、错误日志和优雅停止。
- consolidation/run 认证 RPC，支持手动触发与隔离验收。
- 默认只生成 candidate，不自动确认或覆盖事实。

## 验证

- 中英文 Observations、别名归并、关系 revision、worker 和 RPC 测试通过。
- 全部 Node 352/352、客户端 85/85、TypeScript、构建与压缩包通过。
- 全部修改仅在源码和隔离环境验收，不更新 desktop。

## 下一步

- M4：查询规划、多跳证据合并、答案准确率和同预算竞品评测。
