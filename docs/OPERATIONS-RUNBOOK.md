# 运维手册

## 日常

默认静默运行。查看 overview、ops/health、sources/jobs、models 和 runtime_state；无严重错误不主动打扰用户。Paused/SafeStopped 持久化，重启不会自动恢复后台工作。

## 运行控制

1. 先确认当前 revision 和 scope。
2. 全局暂停：停止新来源、评测、灰度和提升，读取与回滚保留。
3. 恢复：重新检查授权、候选和 revocation。
4. 安全停止：输入“安全停止”，失败保持原状态；需要恢复时显式执行恢复。

## 健康异常

- STORE_UNAVAILABLE/DIRECTORY_NOT_WRITABLE：修正授权目录，不复制数据库到云目录。
- knowledgeIntegrity 失败：进入降级，检查恢复包，不把 health 写成 healthy。
- ROUTE_POLICY_FORBIDDEN：检查 endpoint、账号、区域、保留、预算和 revocation_sequence；未改变维度可幂等续期。
- 模型失败：检查真实 provider 健康和配额，不自动切换到未知目的地。

## 备份与恢复

使用隐私与审计中的 ops/backup，保存 manifest、恢复包和恢复秘密。恢复前先验证 RecoveryPackage、RevocationLedger、CAS 和 commit point，再恢复记忆/知识/图谱并执行搜索验证。失败保持只读，不整库覆盖。

## 生命周期

安装/升级使用 lifecycle-cli.mjs install/upgrade；恢复使用 recover；卸载使用 uninstall。默认保留数据与恢复包，删除用户数据必须专用确认。不要通过复制 SQLite 文件同步设备。

## 长稳与发布

- remote-policy-soak.jsonl/status：真实 remoteBase 功能心跳。
- remote-policy-resources-2.jsonl/status：RSS、CPU、打开文件和趋势；第一轮监控失败已保留，恢复监控带重试。
- console-e2e-6.log：真实 Electron 控制台。
- harness-built-e2e-3.log：真实 CLI/stdio MCP。

每日实现任务 schedule-64e5fd2d-5f6b-4452-88b7-0e817bfe5d29，周一复核 schedule-8c377bcb-a0e5-4200-87de-5f4288028ffa。

24 小时完整窗口、Windows 原生 runner、签名/公证、真实双设备和真实 RSI 未结束或未配置时保持 Pending。

完整入门见 [USER-GUIDE.md](USER-GUIDE.md)，卸载细节见 [LIFECYCLE.md](LIFECYCLE.md)。
