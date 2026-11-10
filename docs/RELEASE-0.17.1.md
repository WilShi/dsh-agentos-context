# agentOS context 0.17.1 发布说明

日期：2026-11-10。基线：0.17.0。

## 证据窗口与成本优化

- memory/distill mode=turns 支持当前轮 + 前后各一轮的三轮上下文窗口，window 可调 0–3，默认 1。
- 保留当前轮原文、Session 日期、diaId、speaker、contextText 和 source lineage，避免模型改写事实。
- 会话专用提炼提示保留人名与日期；每块最多 6 条候选事实，普通捕获默认仍为 3 条。
- 修正 Session 头/contextText 的引用支持校验，避免逐轮证据误报。
- 40 题对照：裁判正确率与整段会话相当，实际证据成本约降低 85%。
