# agentOS context 0.10.6 发布说明

日期：2026-11-08。基线：0.10.5。

## 修复

- 幂等重放在自动去重/强化之前处理：同一 idempotencyKey 不再先递增 revision，随后可按原 revision 修订。
- 增加开启 autoConsolidate 与 dedupEnabled 的真实顺序回归。
- desktop 切换到已验证的 int8 本地模型缓存，384 维跨语言语义召回通过。
- 向量回填键覆盖 provider/model/dtype/cache，切换缓存后会重新构建历史向量。

## 验证

- 真实 desktop 发现 0.10.5 的幂等重放会先强化再返回同 ID，已在本版修复。
- 记忆噪声检索过滤、公共写入参数与 expectedRevision 已实测。
