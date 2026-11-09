# agentOS context 0.15.0 发布说明

日期：2026-11-09。基线：0.14.0。

## M5 外部 SDK、连接器与真实答案评测

- createAgentOSMemoryClient：认证 SDK，支持保存、搜索、读取、审核、巩固、导入导出、指标和 answer/evaluate。
- 新增认证 memory/search RPC，SDK 不使用列表接口冒充混合搜索。
- 文件连接器：根目录边界、大小上限、来源捕获。
- HTTP 连接器：主机 allowlist、HTTPS、大小上限、敏感查询参数清理。
- 程序性经验评估：区分 retrieved 与答案实际 used，计算步骤覆盖和引用支持率。
- 宿主真实答案模型：流式 JSON 答案、引用定位、格式/截断/错误处理。
- verify:real-answer-quality 独立入口，没有隔离 host 和模型时明确 skipped/unavailable。

## 验证

- Node 385/385、客户端 85/85、TypeScript、构建、答案质量、程序性使用和压缩包通过。
- SDK/连接器/host answer/RPC 测试通过。
- 真实模型命令在未提供隔离 host 凭据时输出 skipped，不伪造真实模型成绩。
- 全部修改仅在源码和隔离环境验收，不更新 desktop。
