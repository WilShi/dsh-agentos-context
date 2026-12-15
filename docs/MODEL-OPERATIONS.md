# 模型与路由运维

## 提供方

支持本地、自托管、SaaS 和自定义 provider，分别管理健康、模型版本、配额、退役、embedding、rerank、OCR 和 vision。健康检查成功不等于答案质量、grounded 或成本达标。

## 已实测模型

通过 Ark 的合成证据调用已验证：kimi-k3-1-pro-261024、glm-5-4-261123、deepseek-v4-pro-ga-260813、doubao-seed-2-1-pro-260915。Qwen4-Max 没有可用 endpoint/凭据，未配置也未验证。

Codex 和 Claude Code 的交叉调用脚本位于 validation/harness/run-codex.sh 与 run-claude.sh；凭据只从现有本机配置/环境读取，不写入项目。

## 路由与退役

- RoutePolicy 未改变维度时续期幂等，维度变化递增 revocation_sequence 并撤销旧 grant。
- 改变 endpoint、账号、区域、模型版本、保留、用途或预算必须重新授权。
- 退役不会隐式切换到未知目的地；清理凭证、grant、索引和任务状态，保留审计。
- 远程故障、额度耗尽、超时和不可钉版本进入降级，不伪造健康或自动换 provider。

## 评测边界

EvaluationGrant 绑定 dataset manifest、retained family、endpoint、模型、retention 和原子预算。隐藏集只能留在本地 controlled boundary，不能发送 SaaS。

真实模型验证：scripts/verify-real-answer-quality.mjs；配对与认证：tests/rsi-protocol-evidence.test.js；SLO：validation/reports/slo-benchmark.json，协议见 [BENCHMARKING.md](BENCHMARKING.md)。
