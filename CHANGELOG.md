# Changelog — @wilshi/dsh-agentos-context

## 0.20.0 — 2026-12-27

DSH 0.4.0-rc.1 适配。

- `engines.dsh` 与 `@deepseek-ai/dsh-tools` peer 放宽到 `>=0.2.1-rc.5 <0.5.0-0`。
- `MessageSourceMap` 的模块声明迁移到 `@deepseek-ai/dsh-llm/types`（`import type {}` 同步）。
 - MCP server 元数据版本字面量更新为 0.20.0。
- 0.4.0-rc.1 实测：dump-config 0 skip/0 disable，`include:agentos-context` enabled+active；设置 → 记忆、会话 Memory 视图、检索设置保存、`memory/save` + `memory/search` RPC 正常，console 0 error。
- 兼容 0.2/0.3 的旧关联服务键 `remote.credentials` 暂留（0.4 会静默规范化为 `remote:credentials`）。
- 详见 [docs/RELEASE-0.20.0.md](docs/RELEASE-0.20.0.md)。

## 0.19.0 — 2026-12-18

- Personal Context / Self-Evolution v2（授权来源、证据知识库、图片/OCR、模型路由、运维控制台、持久化多设备同步、受控自进化等），详 `docs/PERSONAL-CONTEXT-V2.md`。该版本未单独提供 release note。

更早版本见 `docs/RELEASE-*.md`。
