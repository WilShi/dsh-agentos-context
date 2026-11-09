# agentOS context 0.14.0 发布说明

日期：2026-11-09。基线：0.13.1。

## M4 查询规划与答案级优化

- 中英文 query planner：current/historical/disputed/procedural/open-inferential。
- 实体提示、关系提示、多跳识别、UTC 半开时间区间。
- 时间范围实际参与 validFrom/validTo 证据过滤。
- 争议与历史查询自动选择对应检索范围，显式 boolean 参数可覆盖推断。
- 多跳图证据与程序性 preferred-layer 通道合并，保留 searchModes 和 queryPlan 元数据。
- 抽取式答案组合、引用支持率、未支持断言、答案准确率和 token 预算评测。
- 同预算对比使用 lexical baseline，不冒充 Mem0/Zep 实测。

## 验证

- Node 371/371、客户端 85/85、TypeScript、构建、答案质量和压缩包通过。
- 答案质量 fixture：answerAccuracy=1、citationSupportRate=1、unsupportedClaims=0。
- 全部修改仅在源码和隔离环境验收，不更新 desktop。

## 下一步

- M5：外部 SDK/连接器、实体与程序性经验的实际使用评估，以及答案质量与真实模型的对照实验。
