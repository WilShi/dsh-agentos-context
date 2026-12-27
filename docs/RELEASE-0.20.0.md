# agentOS context 0.20.0 发布说明

日期：2026-12-27。基线：0.19.0。

## DSH 0.4.0-rc.1 适配

- 兼容范围：`engines.dsh` 为 `>=0.2.1-rc.5 <0.5.0-0`；`@deepseek-ai/dsh-tools` peer 同步为同一范围。
- LLM 类型映射：`declare module '@deepseek-ai/dsh-llm'` → `declare module '@deepseek-ai/dsh-llm/types'`，`import type {}` 同步改为 `@deepseek-ai/dsh-llm/types`。`MessageSourceMap['agentos-context']` 的类型合并搬到 DSH 0.4 的新入口（仅类型，无运行时改动）。
 - MCP server 元数据版本字面量从 0.17.2 同步到 0.20.0。
- 46 条升级指南逐项核对：本插件不创建 Agent、不监听 `agent/request-error`、不使用 `ctx.timer`、不消费 workspace v3 / workspace files / session search / forge / jobRegistry / CUA / PTC / compaction 等变更面，也没有 `ctx.on(..., boolean)` 布尔 prepend。客户端 `inject` 的 `remote.credentials` 属于 0.4 已静默规范化的旧关联服务键（`remote:credentials`）；为保留 DSH 0.2/0.3 兼容暂留旧名，0.4 实测可正常注入。
- 0.4.0-rc.1 实测（Node v24.24.0，profile `desktop040`，独立测试 home 与独立空 `contextDbPath`）：
  - `--dump-config` exit 0；无 `skipping profile bundle` / `disabling profile plugin`（仅既有 `dsh-opencontext` stale patch warning）。
  - `pluginManager/listPlugins`：`include:agentos-context` enabled=true、fiberPhase=active（240 active / 271 entries）。
  - 独立空 `contextDbPath` 首次启动生成新 vault 与 `agentos-context/recovery-secret` credential record（0.4 `ctx.credentials.modifyRecord` 路径正常）。
  - RPC：`agentos-context/v1/scopes`、`bootstrap`、`memory/save`、`memory/search` 均 200 OK。
  - UI（headless Chrome）：设置 → 记忆 section 渲染；召回 token 预算 1600→1610 保存并回读 → 1600 还原；会话 Memory 视图渲染，返回对话切回 Chat；console 0 error。
  - 临时把 repo 的 `node_modules/@deepseek-ai/{dsh-llm,dsh-tools}` 换到 0.4.0-rc.1 后重启：仍 enabled+active，RPC 与设置页正常（peer swap 测试后已还原）。
- 类型检查：0.2.1-rc.5 dev 类型面通过；用临时 tsconfig 把 `@deepseek-ai/*` 映射到 0.4.0-rc.1 类型声明也通过。

## 已知问题

- 既有 vault（`~/.agentos-context/security`）的 recovery secret credential record 在 `~/.dsh/.credentials.yaml` 缺失：插件启动时按设计 fail-closed 报 `RECOVERY_SECRET_REQUIRED`。DSH 0.3 主 profile 中它本来也 enabled 但未 active；这不是 0.4 回归。不要静默删除 vault；恢复建议见 `dsh-040-adapt/notes-agentos.md`。
- 本地 `node scripts/run-tests.mjs`：814 项中 809 pass / 4 fail / 1 skipped。4 个失败均为缺少本地跨平台 release artifact（`artifacts/cross-platform/...`）的既有环境问题，与本次改动无关；`vitest` 8 文件 / 103 tests 全过。`desktop/node_modules/@electron/asar` 本地缺失会让 desktop-structure 测试结束后报 ERR_MODULE_NOT_FOUND（临时软链补上后复跑，未改仓库文件）。
