# agentOS context

Local-first long-term agent memory, hybrid retrieval and a source-backed knowledge workbench. Memory, document knowledge, evidence, a finite ontology and human review share one native DSH interface, with no required external service.

## Highlights

- **Offline hybrid retrieval**: BM25, light English stems, CJK bigrams, adjacent phrases, graph evidence, RRF fusion and MMR diversification with scoped index caches.
- **On-device semantic vectors**: Transformers.js is included, with multilingual-e5-small (384 dimensions) for cross-lingual recall. Model downloads require explicit consent and the cache is configurable.
- **Standard endpoints (optional)**: OpenAI-compatible /v1/embeddings is supported. Remote HTTPS egress and model downloads are authorized independently; non-loopback plain HTTP is rejected.
- **Automatic memory**: deterministic local extraction of preferences, decisions, constraints, facts, plans and outcomes in Chinese and English. Chatter and unstructured task prompts are skipped by default. Host-model distillation adds evidence, confidence and derived markers.
- **Evidence windows**: per-turn source text plus neighboring turns preserve names, dates and exact evidence while reducing full-session prompt cost.
- **Automatic consolidation**: alias-aware entity merging, repeated-preference/failure observations and procedural candidates with source-backed audit trails.
- **Query planning and evidence quality**: bilingual temporal, disputed, procedural and multi-hop planning with answer/citation support metrics and same-budget evaluation.
- **External access**: authenticated SDK, bounded file/HTTP connectors and a real-model answer evaluation entrypoint; see [SDK documentation](docs/SDK.md).
- **Operations**: SQLite integrity checks, WAL backups, health metrics and bounded backup names; see [operations documentation](docs/OPERATIONS.md).
- **Layers and scopes**: working / episodic / semantic / procedural and run → agent → workspace → user → app → global. Workspace working memory resumes across sessions; run remains session-private.
- **Temporal validity**: validFrom / validTo and expiry are applied during retrieval. Invalidation appends a revision instead of deleting history.
- **Knowledge base**: local parsing for TXT, DOCX, XLSX, PPTX, PDF, ODT, ODS, ODP, ODG, RTF and EPUB, without external parsing services.
- **Evidence and review**: immutable revisions, source lineage, exact relationship quotes and pending → confirmed/rejected human review, including disputed/superseded lifecycle states, historical retrieval and rollback.
- **Portability and metrics**: JSONL / JSON / Markdown import/export, dry-run conflict previews, retrieval latency, zero-hit rate, channels and injected-token metrics.

## Install

```bash
dsh plugin --profile <name> add @wilshi/dsh-agentos-context
```

Local embedding and document parsing dependencies are included; no optional package installation is required. Restart DSH after installation. Model files are never downloaded automatically: allow first-use download in Settings → Memory → Retrieval & embeddings, or point the cache at an existing local model.

## DSH compatibility

| DSH runtime | Status |
| --- | --- |
| 0.4.0-rc.1 | Verified: gate, plugin load, Settings → Memory, workbench, Conversation Memory view, retrieval-settings save and memory save/search RPC (Node 24) |
| 0.3.0-rc.2 | Supported (previous baseline) |
| 0.2.2-rc.5 | Supported (legacy Conversation view switching path retained) |

`engines.dsh` accepts `>=0.2.1-rc.5 <0.5.0-0`, and the `@deepseek-ai/dsh-tools` peer uses the same range. DSH 0.4 merges `MessageSourceMap` entries into `@deepseek-ai/dsh-llm/types`; the plugin declares its `agentos-context` source kind there. On DSH 0.3.0, Conversation View focus is a tagged `ConversationFocus` value; the Memory view returns to Chat through the conversation tab strip when the legacy view-switch call is ignored. The client still injects the legacy `remote.credentials` associated-service key (DSH 0.4 normalizes it to `remote:credentials` without a warning), keeping DSH 0.2/0.3 compatibility. DSH 0.4.0-rc.1 requires Node `^24.22.3 || >=26.13.1`; local verification used Node v24.24.0.

## Recommended configuration

```yaml
- id: agentos-context
  config:
    embeddingProvider: local
    localEmbeddingModel: Xenova/multilingual-e5-small
    localEmbeddingCacheDir: /absolute/path/to/model-cache
    allowModelDownloads: false
    allowRemoteModels: false
    recallTokenBudget: 1600
    recallItemMaxChars: 600
```

- `embeddingProvider`: `auto`, `local`, `openai`, or `off`.
- `localEmbeddingCacheDir`: absolute local model cache directory.
- `allowModelDownloads`: permit first-use model downloads (default `false`).
- `allowRemoteModels`: permit selected text and credentials to be sent to a remote HTTPS model service (default `false`).
- `recallTokenBudget`: evidence budget per recall (default 1600).
- `recallItemMaxChars`: per-item relevant excerpt limit (default 600).
- `contextDbPath`: optional database path; new installations default to `~/.agentos-context/context.db`.

OpenAI-compatible endpoints use standard `/v1/embeddings`. Models and credential references are configured in Settings. Credentials are resolved per call and never written to docs or logs.

## Workbench

Settings → Memory includes:

1. **Memories**: search, layer filters, revise, invalidate and retire.
2. **Graph**: 2D / WebGL 3D, community folding, source details and human review.
3. **Knowledge**: upload, search, chunk inspection, reindex and delete.
4. **Portability & metrics**: JSONL export, file import, conflict preview, latency and injection cost.

Only `memory_*`, `knowledge_*` and `context_prepare` tools are registered by default. An internal compatibility switch for older sessions is not part of the default product surface.

## Verification

### Regression and scale

Node tests, client Vitest, strict TypeScript, builds and archive inspection run in the release gate. A real 10,000-record SQLite verification checks oldest/newest recall, scope isolation, revisions and retirement, with steady-state query p95 around 15 ms.

### LoCoMo retrieval benchmark

The official locomo10.json fixture contains 10 conversations, 272 session memories and 1,536 cat1–4 questions. The metric is whether the gold-evidence session enters top-k, **not answer accuracy**.

| Implementation | R@1 | R@3 | R@5 | R@10 | MRR@10 |
| --- | --- | --- | --- | --- | --- |
| Legacy literal search | 61.2% | 82.4% | 88.6% | 95.1% | 0.729 |
| Current production retrieval | **68.8%** | **85.5%** | **91.0%** | **96.0%** | **0.782** |

Relevant excerpts and budgeted framing average about **320 tokens/question**, compared with about 4,015 for raw top-5 session text.

```bash
node scripts/verify-retrieval-benchmark.mjs --modes legacy,bm25-reference,improved
```

## Privacy

- Memory and documents stay on the local machine by default.
- Model downloads and remote text egress are separate opt-ins.
- Non-loopback plain HTTP is always rejected; remote services require HTTPS.
- Credential-shaped content is rejected during automatic capture and explicit writes.
- Recalled evidence is labelled as untrusted historical material and is never promoted to instructions.

## Limitations

- Multi-hop, open-domain and automatic contradiction handling still need model assistance or human review. No claim of universal superiority is made.
- Scanned PDFs require OCR, which is not enabled. Convert legacy binary formats to OOXML/ODF first.
- Organization-wide multi-tenant ACL, cross-device sync and general OWL reasoning are not provided.
- Embedding quality depends on the model and corpus; vectors are only one retrieval channel.

## License

MIT. See `LICENSE.attribution` and `THIRD_PARTY_NOTICES.md` for upstream notices.
