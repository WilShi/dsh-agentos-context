# 签名撤销 Feed

## 不变量

- 每条记录包含 sequence、previous_digest、issued_at、not_before/not_after、payload、digest 和 Ed25519 signature。
- PersistentRevocationFeed 在 LocalWriter 事务内签发和安装，ctx_revocation_state 保存单调 head_sequence/head_digest。
- 安装必须从当前 head+1 连续接续，拒绝 REVOKE_ROLLBACK、REVOKE_CHAIN_GAP、REVOKE_CHAIN_INVALID 和 REVOKE_SIGNATURE_INVALID。
- 重启后高水位保持；过期新记录拒绝 REVOKE_EXPIRED，head 过期时 status.fresh=false。

## 状态语义

status(id) 同时返回 fresh、candidate_revoked、head_sequence 和 head_digest。过期 feed 不能作为新鲜撤销证明；过期记录不再被报告为当前有效撤销，但发布仍必须拒绝 stale feed。

## 边界

撤销 Feed 是独立的发布控制面，不由候选生成器写入，也不能被静态状态或普通记忆修改。签名私钥保留在独立 signer，DTO 不包含私钥。
