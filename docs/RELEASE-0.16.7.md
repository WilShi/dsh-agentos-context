# agentOS context 0.16.7 发布说明

日期：2026-11-09。基线：0.16.6。

- 实测 7000-token 证据上限降低成本但会降低答案正确率，因此改为可选参数，默认 0（不截断）。
- evidenceTokenBudget=7000 仍可用于同预算对照实验，并保留查询相关轮次选择。
- 保持 evidenceTokens 和 evidenceTruncated 的实际成本与截断报告。
