# 真实设备画像与 SLO

本仓库的可复现测量入口为 validation/harness/profile-and-slo.mjs。测量使用授权合成数据，不读取用户数据库。

当前实测环境：Apple M3、8 核、24 GiB、macOS arm64、Node 22.22.3、node:sqlite。

数据档位：100 / 1000 / 10000 条记忆，10 / 50 / 100 篇知识文档，含中英文混合。

- 记忆检索在计时前执行 3 次 warmup，知识与控制台各执行 1 次；冷启动原始失败记录单独保留。
- 预热后 SLO 全部通过，large 记忆检索 p95 约 53.78 ms，备份约 128 ms。
- 真实四模型健康与 grounded 证据来自独立 Ark 调用，不把健康检查当质量排名。
- Mem0、Zep、Letta 尚未实测，状态 Pending，不声称领先或等效。

机器可读结果：validation/reports/device-data-profile.json、slo-benchmark.json、slo-evidence.md。
协议：validation/reports/benchmark-protocol.md。
