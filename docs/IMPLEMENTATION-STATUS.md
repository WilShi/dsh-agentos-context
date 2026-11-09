# agentOS context Implementation Status

## 0.16.0 (2026-11-09)
- Adds SQLite integrity-checked backups, health RPC/SDK, real connector acceptance and same-evidence answer comparison.

## 0.15.0 (2026-11-09)
- Adds authenticated SDK, file/HTTP connectors, procedural usage evaluation and host real-model answer evaluation entrypoint.

## 0.14.0 (2026-11-09)
- Adds bilingual query planning, temporal/disputed/procedural evidence merging, multi-hop metadata and extractive answer/citation evaluation.

## 0.13.0 (2026-11-09)
- Adds alias-aware entity merging, bilingual Observations, background consolidation worker and consolidation/run RPC.

## 0.12.0 (2026-11-09)
- Adds conflict lifecycle states, reviewed revisions, disputed/superseded retrieval filters, memory_review RPC/tools and bilingual workbench review UI.

## 0.11.0 (2026-11-09)
- Adds bilingual MemoryRecord v2, host streaming distillation, source evidence and English fallback extraction. M2 conflict lifecycle and M3 graph/consolidation are next.

## 0.10.14 (2026-11-08)
- Unifies recency/provenance identity and warm/cold index membership; future-valid records activate without a rebuild.

## 0.10.13 (2026-11-08)
- Hardens scoped revision tombstones, exact-scope replacement, full revision identity and complete paginated cold loading.

## 0.10.12 (2026-11-08)
- Incremental, revision-safe scoped BM25 indexes with startup prewarm, temporal prefiltering, tombstones and cross-writer cache freshness.

## 0.10.11 (2026-11-08)
- Upgrades Transformers to 4.3.2 and pins runtime ONNX Runtime to 1.31.1; real int8 inference followed by process.exit(0) succeeds without SIGABRT.

## 0.10.9 (2026-11-08)
- Query-scoped legacy tail rescue restores open-domain R@10 to 82.6% without lowering overall R@1/R@3 or other categories.

## 0.10.5 (2026-11-07)
- Connects conservative fallback ontology candidates to actual capture; preview hash races fixed; benchmark diversity experiment added.

## 0.10.4 (2026-11-07)
- ABI-safe knowledge store, latest-only complete exports, dynamic provider lifecycle, vector backfill, recall noise filtering, temporal list filtering, preview binding, endpoint normalization and public write API improvements. 321 Node tests and 84 client tests pass.

## 0.10.0 (2026-11-07)

### Independent open-source product
- Public identifiers, settings namespace, memory view, evidence wrapper and API paths use agentOS naming.
- Default tools contain only descriptive public names; compatibility aliases are internal opt-in behavior.
- No deployment-specific gateway choices, model ID preferences or company setup instructions are exposed.
- Local embedding and document parsing dependencies are included by default.

### Verified
- Node 306/306 and client Vitest 78/78 pass; strict TypeScript has no errors.
- One active agentOS loader row and one internally disabled compatibility row compose correctly, with 34 authenticated RPC routes.
- Real local model returns 384-dimensional vectors and supports cross-lingual semantic recall in an isolated database.
- LoCoMo session-level retrieval: R@1 61.2%→68.8%, R@10 95.1%→96.0%; relevant evidence averages about 320 tokens/question.
- Real 10,000-record verification checks scale, scope isolation and revision correctness.

### Remaining limitations
- No universal claim of superiority over all open-source memory systems.
- Multi-hop/open-domain quality, automatic contradiction understanding, OCR, organization ACL and cross-device sync remain bounded or deferred.
