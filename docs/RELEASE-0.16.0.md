# agentOS context 0.16.0 发布说明

日期：2026-11-09。基线：0.15.1。

## M6 运维与生产加固

- SQLite WAL checkpoint、文件备份、integrity_check 和 foreign_key_check。
- 固定备份目录与安全文件名，禁止路径穿越和覆盖已有备份。
- ops/health 与 ops/backup 认证 RPC，SDK health/backup 方法。
- 健康状态包含 SQLite 完整性、scope/记忆/文档数量、检索指标、向量错误和最近备份时间。
- 真实文件与 loopback HTTP 连接器接入验收。
- answer/evaluate 返回同证据、同预算的抽取式基线与模型答案对照。
- 真实模型未配置时仍明确 unavailable，不伪造对照成绩。

## 验证

- Node 386/386、客户端 85/85、TypeScript、构建、答案质量、程序性使用、连接器和压缩包通过。
- 备份可重新打开并读取原始记忆，完整性检查通过。
- 全部修改仅在源码和隔离环境验收，不更新 desktop。
