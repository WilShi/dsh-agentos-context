# agentOS context 0.10.9 发布说明

日期：2026-11-08。基线：0.10.8。

## 检索优化

- 对 would/might/could/likely/potentially/suspected/nickname/challenges/advice/appropriate 等推断式查询，在第 4 名以后加入旧版宽词法覆盖信号，权重 0.1。
- 前三名严格保持不变；非推断式查询不启用尾部救回。
- 同时作用于单通道检索与多通道融合，生产路径与基准默认配置一致。

## 基准结果

- open-domain R@10：80.4% → 82.6%，追平旧版；R@1 40.2% 不变。
- 总体 R@1 68.8%、R@3 85.5% 不变；R@10 96.0% → 96.1%，MRR 0.782。
- multi-hop、single-hop、temporal 指标均未回退。
- 新增前三名保持与非推断式查询不变回归。

该指标仍是会话级检索召回，不是答案准确率。
