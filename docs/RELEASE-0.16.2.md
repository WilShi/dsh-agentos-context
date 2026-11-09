# agentOS context 0.16.2 发布说明

日期：2026-11-09。基线：0.16.1。

- answer/evaluate 失败时记录不含秘密内容的错误码，便于区分模型认证、网关和输出格式问题。
- 支持中英文组合陈述的引用支持判定，避免把两个有来源的陈述合并时误报为幻觉。
- 真实 deepseek-v4-1-flash-261017 中英文对照已完成，模型答案和基线均达到 answerAccuracy=1、citationSupportRate=1、unsupportedClaims=0。
