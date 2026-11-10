# agentOS context 0.17.0 发布说明

日期：2026-11-10。基线：0.16.7。

## 会话提炼与证据成本优化

- 新增 memory/distill：按块提炼长会话为原子事实候选，默认 candidate，需 memory/review confirm 才进入当前召回。
- 每块保留原始 source.content、chunk index/count、语言、证据、置信度和 derived 元数据。
- host distiller 支持 answerProvider/answerModel 显式选择，避免默认 auto 提供方与实际答案模型不一致。
- 用于比较原始会话与提炼记忆的召回、证据 tokens 和官方裁判正确率。
