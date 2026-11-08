# agentOS context 0.10.7 发布说明

日期：2026-11-08。基线：0.10.6。

## 修复

- 幂等重放兼容 candidate 生命周期及派生 metadata，避免首次自动判候选后重放误报冲突。
- 显式 idempotencyKey 遇到完全相同内容时直接返回已有记录，不重复强化或递增 revision。
- 新增 exact duplicate 与 candidate placement 重放回归。
