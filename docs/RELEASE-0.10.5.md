# agentOS context 0.10.5 发布说明

日期：2026-11-07。基线：0.10.4。

## 修复

- 将 extractFallbackOntology 真正接入 capture：无远程提炼时，明确的项目/服务名和来源可核对的关系才进入 pending 候选。
- 新增无 distiller 的 capture 回归，避免“只 import、不调用”的假启用。
- 导入预览 hash 竞态已修复；benchmark 支持 diversity 对照实验。

## 已知限制

- LoCoMo open-domain R@10 仍为 80.4%，低于旧版 82.6%；多样性阈值实验未改变结果，尚未宣称修复该退化。
- 当前运行中的旧 DSH 进程需重启后才会加载新的 capture/provider/backfill 逻辑。
