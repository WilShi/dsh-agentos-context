# 本地隐藏评测集与 RSI 预注册

## 隐藏包

- writeHiddenEvaluationPackage 将原始问题、期望答案和证据以 AES-256-GCM 加密保存到本地 hidden-evidence.enc，权限 0600。
- dataset.json 只保存 EvaluationDataset、EvidenceRef、包哈希和加密元数据，不包含原始答案或证据文本。
- loadHiddenEvaluationPackage 校验密文摘要、包哈希、任务 ID 与 GCM 认证，篡改会失败，云同步路径在创建前拒绝。
- 密钥只由调用方提供，不写入 manifest、日志或同步对象。

## RSI 预注册

- createHiddenRsiPairs 生成三个连续 parent→child 配对，retained_task_family_hash 跨配对唯一，anchor_set_hash 跨代一致。
- signRsiPreRegistration 使用真实 Ed25519 签名；AppendOnlyRsiRegistry 拒绝重放和事后修改。
- 预注册只冻结测量、记账和比较口径，不冻结被测生成策略。

## 边界

本地隐藏 ABI 可以验证受信 EvidenceRef 的调用路径，但不等于真实隐藏集质量、泛化或 RSI-G0 至 RSI-G3 认证。隐藏集不能走 SaaS；外部模型必须使用公开或合成数据并满足独立保留政策。
