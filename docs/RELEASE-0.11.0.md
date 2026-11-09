# agentOS context 0.11.0 发布说明

日期：2026-11-09。基线：0.10.14。

## M1 中英文记忆改造

- 新增 MemoryRecord v2：语言、证据、置信度、生命周期、validity、derived、schemaVersion。
- 新增宿主 ctx.llm.stream 提炼适配器：BlockAssembler 收集流、检查 finish、复用结构化解析，不伪造非流式 API。
- auto 模式优先使用宿主模型；gateway 模式保留原有 OpenAI-compatible 提炼路径，distillProvider 可配置。
- 中文与英文本地回退均支持偏好、决定、事实和约束；英文补充 prefers/decided/fact 识别。
- 捕获路径保留 evidence、confidence、language、derived 和 validity，结构化记录写入后端。
- 提炼提示词明确中文/英文保持源语言，不翻译。

## 验证

- 中英文 MemoryRecord、fallback、宿主 streaming、终止错误、max-token、缺失 provider 测试通过。
- 全部回归与 TypeScript 检查通过。
- 全部修改仅在源码和隔离环境验收，不更新 desktop。

## 下一步

- M2：冲突生命周期、candidate 审核晋升和 disputed/superseded 语义。
- M3：实体消解、时间关系和后台自动巩固。
