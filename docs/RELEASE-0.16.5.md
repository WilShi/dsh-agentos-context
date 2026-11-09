# agentOS context 0.16.5 发布说明

日期：2026-11-09。基线：0.16.4。

- answer/evaluate 新增 evidenceTokenBudget，默认 7000 tokens，硬限制实际证据成本。
- 模型答案、独立裁判和抽取式基线共享同一份截断证据，返回 evidenceTokens、evidenceTruncated 和 evidenceTokenBudget。
- 答案评测 tokenBudget 与检索证据 evidenceTokenBudget 分离，避免把答案长度误当检索成本。
