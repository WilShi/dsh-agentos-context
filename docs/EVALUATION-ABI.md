# EvaluationGrant 与 PayloadABI

## 目标

P1-117 的评测出口默认只接受 EvidenceRef 和声明式模板。候选不能直接提供任意文本、Buffer、base64 或自定义 endpoint。

## 配额

- PersistentEvaluationLedger 在 SQLite writer 事务内检查 grant、数据集/保留族哈希、boundary、endpoint、model、retention、预算和 call_id。
- ctx_eval_calls 同时承担配额预留和 Outbox 记录；重启后 committed 预留仍占用预算，不能重复扣减。
- reconcile 只允许 committed/unknown 进入 succeeded/failed/unknown，终态不能重开或退款重放。
- 领域错误码保留为 EVALUATION_*，不会被 writer 错报成通用 STORE_FAILURE。

## ABI

- sealPayloadAbiTemplate 绑定 dataset_manifest_hash、retained_task_family_hash、boundary、hidden_excluded、endpoint、model、retention、字段和 allowed_revision_ids。
- renderPayload 只接受 revision_id/blob_hash，受信 loadEvidence 返回原文后重新计算 SHA-256 并校验血缘。
- 原始 content/text/bytes/data/raw/base64 字段、未声明字段、未允许 revision、哈希不匹配和超出字节预算均拒绝。
- runEvaluationWithAbi 先生成受信消息，再消费配额；外部 invoke 只收到结构化 messages、payloadDigest、templateHash 和 evidenceRefs。

## 边界

当前测试使用本地受信 invoke，不把它冒充真实 SaaS 质量或隐藏集认证。隐藏集只能使用本地 controlled boundary，SaaS 必须 zero-retention。
