# 存储与审计容量策略

## 目录边界

- assertSqliteLocation 在打开数据库前检查真实路径，拒绝 Dropbox、OneDrive、iCloud、CloudStorage、Nextcloud 等云同步目录和 UNC/NFS/SMB 网络路径。
- 真实路径解析覆盖符号链接，不能通过 link 绕过云目录阻断。
- assertBackupLayout 区分原始 SQLite staging 与已提交加密恢复对象：云端只能接收加密对象，原始 SQLite/WAL staging 必须留在可靠本地目录。
- 云目录拒绝发生在创建数据库之前，避免生成半成品文件。

## 静态加密

inspectAtRestEncryption 分开报告 KeyVault 元数据加密、数据库内容加密和恢复包加密。KeyVault 存在不等于 SQLite 明文内容已加密；默认 databasePayloadEncryption=unencrypted，恢复包默认 encrypted-recovery-package。

## 审计容量

- AuditCapacityController 使用 SQLite 持久 usage、event 和 legal_hold 表。
- 软配额只降级提示，硬配额/类别配额 fail-closed；不允许写入则不产生副作用。
- legal hold 持久保存，禁止自动 pruning；decision、revocation、release 不进入自动 pruning 候选。
- ContextStore 的 ctx_changes 审计写入通过 inTransaction 记录，处于同一 writer 事务，容量不足会回滚业务变更。
- 关闭、重启后配额和 legal hold 保留。
