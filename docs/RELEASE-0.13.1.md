# agentOS context 0.13.1 发布说明

日期：2026-11-09。基线：0.13.0。

## 修复

- 将 consolidationWorker 初始化移到 RPC handler 注册之前，避免 consolidation/run 永远返回 disabled。
- 重新构建并安装隔离包，避免同版本号缓存影响验收。
