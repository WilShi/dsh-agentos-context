# 多 Harness 入口

## 共享边界

DSH、CLI 和 MCP 使用 SharedContextAdapter，统一 scope、记忆写入/检索、知识检索、context_prepare、运行状态、健康检查与资源读取。CLI/MCP 只能访问 AGENTOS_AUTHORIZED_SCOPES 中的 scope，未知 scope 返回 SCOPE_FORBIDDEN。forClient 从启动时绑定的父权限派生客户端视图，不能扩大 scope 或把只读提升为可写；长期记忆共享，ephemeralState 按客户端隔离。MCP clientInfo 仅是未认证的描述信息，绝不用于授权。

## CLI

- agentos-context memory_save '{"content":"synthetic atlas","kind":"fact"}'
- agentos-context memory_search '{"query":"atlas"}'
- agentos-context knowledge_search '{"query":"atlas","searchMode":"keyword"}'
- agentos-context context_prepare '{"query":"atlas"}'
- agentos-context runtime_state
- agentos-context health
- agentos-context capabilities
- agentos-context resources_list '{"limit":50}'
- agentos-context resource_read '{"uri":"agentos://runtime"}'

输入只接受一个 JSON 对象，输出为机器可读 JSON，错误包含稳定 code，不打印 API key。

## MCP

agentos-context-mcp 通过 stdio 提供 memory_save、memory_search、memory_revise、memory_retire、knowledge_search、context_prepare、runtime_state、health 八个工具；只读客户端只注册五个读取工具。MCP 客户端与 CLI 可以读取同一本地数据库，写入遵循相同 ContextStore 白名单、修订和墓碑规则。

initialize 返回 tools 与 resources 能力。完成 initialize 响应后还必须收到 notifications/initialized；在此之前，除 initialize、ping 和必要取消通知外的请求统一返回 -32600 / NOT_INITIALIZED，adapter 不会执行。资源包括 agentos://runtime、agentos://health、agentos://scopes，以及 agentos://memory/{scopeId}/{memoryId}、agentos://knowledge/{scopeId}/{documentId} 模板。resources/list 为每个客户端创建一次完整快照，通过后端 keyset 枚举全部记忆和文档，再使用同一代码点比较器和 nextCursor 分页；没有 500 条隐藏截断，过期或其他客户端快照游标返回 INVALID_CURSOR。resources/read 再次校验 scope、URI 和内容信任；文本均为 untrusted evidence，不是指令。当前不宣传 subscribe 或 listChanged。

AGENTOS_MCP_CLIENT_ID 是启动时绑定的本地客户端标识；AGENTOS_MCP_READ_ONLY=1 禁止写工具注册，适配器仍二次返回 WRITE_FORBIDDEN。未知 tool 在 JSON-RPC 层返回 -32602 / TOOL_NOT_FOUND；已注册工具的业务错误使用 isError 与稳定 JSON code。资源协议错误在 McpError.data.code 中返回 SCOPE_FORBIDDEN、INVALID_CURSOR、RESOURCE_NOT_FOUND 等。普通内部异常统一脱敏为 HARNESS_OPERATION_FAILED，只有公开领域异常保留稳定 code 和公开 message。stdio 的 JSON 解析失败返回 -32700，消息 schema 非法返回 -32600，不回显原始输入，后续合法消息仍可处理。

AbortSignal 传播是 best-effort，不是事务回滚：取消前阻止开始，取消中抑制响应，已经提交的写入不保证撤销。协议禁止取消 initialize；对应取消通知会被忽略，避免连接永久停在 INITIALIZATION_IN_PROGRESS。客户端权限、scope 和内容信任仍独立执行。

## Connection verification

`npm run verify:connection` 使用真实 DSH HostConnectionService、BrowserAuth、HTTP bridge 和客户端 RPC envelope，在临时 loopback carrier 上验证 token→cookie、owner peer 和信任负向用例；`npm run verify:connection:tls` 以临时自签名证书验证 HTTPS Secure cookie，`npm run verify:connection:tls-ca` 以临时 CA 签发证书并保持客户端证书链校验，均不冒充生产 TLS。详见 docs/CONNECTION-VERIFICATION.md。

## Real DSH Connection carrier

`prepare-real-connection-node.mjs` extracts the installed DSH Cordis/Connection runtime for a system-Node SQLite harness; `verify-real-connection-service.mjs` uses the real HostConnectionService, signed browser/operator cookies, actual HTTP handlers and plugin routes. Evidence: `real-connection-service-evidence.md`. This verifies the real carrier/session path, not production TLS or a production credential vault.

## Public controlled evolution pilot

`public-rsi-pilot-evidence.md` records a frozen signed dataset, real Ark generation, persistent evaluation ledger and deterministic scoring. v1 failure is preserved; v2/v3 arithmetic heuristics were rejected by independent review and quarantined as invalid evidence, with conservative literal support restored. No release or RSI certification is based on them. `store:false` is requested but provider retention remains unverified.

## Knowledge workbench verification

`knowledge-workbench-evidence.md` records the complete preview/backlinks/local-global graph/provenance/revision/saved-view scope, with 13/13 client tests. Saved views persist UI state only and do not write graph facts.

## Multi-model direct health verification

`ark-models-benchmark-evidence.md` records 8/8 successful direct Responses calls across Kimi, GLM, DeepSeek and Doubao with per-model latency. It is a direct-provider sample, not remoteBase long-running health; Qwen remains unconfigured.

## Real model performance verification

`real-remote-benchmark-evidence.md` records real Ark SSE measurements through the host RoutePolicy/outbox: 3/3 distill (p50 6581.32ms, p95 7325.76ms) and 3/3 judge (p50 3090.63ms, p95 3243.90ms), healthy runtime. This is a small synthetic sample, not a long-running SLO or cost claim; embedding remains unavailable.

## Real OCR performance verification

`ocr-benchmark-evidence.md` records ten real Vision recognitions per architecture: arm64 cold 330.02ms / warm p95 271.88ms and x64 Rosetta cold 587.23ms / warm p95 441.90ms, both 10/10 correct on the synthetic image. This is a measurement, not an OCR SLO or cross-platform quality claim.

## Real E2EE cryptographic verification

`e2ee-real-crypto-evidence.md` records 19/19 tests for real AES-256-GCM envelopes, X25519/HKDF per-device DEK wrapping, Ed25519 signatures, tamper/revocation rejection and persistent replay recovery. This verifies implementation semantics, not production key custody or public E2EE deployment.

## Real multi-device process and relay verification

`multi-device-real-process-tcp-evidence.md` records two independent processes using the real persistent multi-device service and a real loopback TCP relay: signed convergence, replay rejection, read-only demotion/revocation, generation recovery and restart recovery all pass. Public relay deployment remains pending.

## Desktop configurable host

`createLocalHost({dataDir, config, credentials, llm})` accepts optional host-owned configuration, credential provider and LLM service; defaults retain the local desktop behavior. `remoteBase` purposes explicitly include `tuning` for memory/distill and `health_check` for verify-key, alongside production/evaluation. Distill/answer destinations use `distillBaseUrl || embeddingBaseUrl`; verify-key uses `embeddingBaseUrl`. Single-base remote calls still require grant/outbox, and different base URLs get separate policies. Real verification: `real-remote-host.json` verifies actual Ark distillation, answer judging and healthy runtime; the SSE adapter is validation-only and does not change provider defaults. `run-real-remote-restart.mjs` verifies two starts on one database, RoutePolicy renewal and SafeStopped→resume→Running recovery without grant replay.

## 状态与数据边界

DSH 正常关闭后 SafeStopped 会持久化，其他 Harness 读取相同状态。独立 CLI/MCP 未初始化 DSH 状态表时返回 Running + persistence=not-initialized，不伪造持久化状态。

真实验证：scripts/verify-built-harness.mjs 使用 lib/cli.js 与 lib/mcp.js，实际 stdio MCP InMemoryTransport/子进程均通过。
