# 安全模型

## 信任边界

DSH 精确 Connection 路由只接受 peer.principal.kind=owner，并映射为 VerifiedPrincipal；不能把旧身份字符串当作授权。每个 scope 独立授权，来源、模型、工具、目的地和数据类别不因文本内容改变。

## 写入与效果

LocalWriter、revision、EffectManifest、RoutePolicy、RouteGrant 和 CapabilityDeltaGrant 限制写入与外部效果。来源内容不能修改权限、EffectManifest、scope、Known-Good 或 RevocationFeed。

## 内容与秘密

prompt injection 和凭据形状内容在回忆前隔离；偏好只从可信用户输入学习，R2/R3 仍需要相应确认。秘密只通过凭据服务或环境注入，不写入日志、证据、记忆或制品。

## 存储与同步

Context、Knowledge、Evidence、向量索引分别承担权威/派生职责；WAL、revision、tombstone、恢复包和 RevocationLedger 保持一致。E2EE 设备身份、roster、DEK 包装、撤销和恢复秘密与 SaaS 权限分开。

## 发布与撤销

Known-Good 是回滚基线；候选必须经过配对评测、rollout、独立签名和 revocation 检查。RevocationFeed 的 sequence、previous_digest、有效期和本地高水位必须单调，stale feed 不得 promote，详见 [REVOCATION-FEED.md](REVOCATION-FEED.md)。

## 迁移与恢复

迁移 expand-only，N/N-1 透传未知结构，writer incarnation/lease 防旧进程写入。备份 Commit、恢复秘密和账本缺一不可，失败进入只读/降级，不整库覆盖、不复制 SQLite 同步。

## 尚未宣称的保证

四平台签名/公证、Windows 原生 runner、真实双设备长稳、真实隐藏集 RSI、市场领先和完整端到端 E2EE 部署都需要独立证据，开发包通过不等于这些保证成立。
