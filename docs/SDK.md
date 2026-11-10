# agentOS context SDK and connectors

The public SDK uses authenticated Connection RPC. It does not create a second memory store or bypass scope policy.

## Client

```js
import { createAgentOSMemoryClient } from '@wilshi/dsh-agentos-context'

const memory = createAgentOSMemoryClient({
  baseUrl: 'http://127.0.0.1:52119',
  token: process.env.DSH_SESSION_TOKEN,
})

await memory.saveMemory({
  scopeId: 'local:/path/to/workspace',
  content: 'User prefers concise answers',
  kind: 'preference',
  layer: 'semantic',
})

const hits = await memory.searchMemories({
  scopeId: 'local:/path/to/workspace',
  query: 'What does the user prefer?',
  limit: 5,
})
await memory.close()
```

Methods: `saveMemory`, `searchMemories`, `getMemory`, `reviewMemory`, `consolidate`, `exportMemories`, `importMemories`, `metrics`, `evaluateAnswer` and `call`.

Remote HTTP is rejected; use HTTPS outside loopback. Do not put credentials in the URL.

## Connectors

```js
import { createFileConnector, createHttpConnector } from '@wilshi/dsh-agentos-context'

const files = createFileConnector({ root: '/path/to/allowed/docs' })
const http = createHttpConnector({ allowedHosts: ['docs.example.com'] })
```

File connectors reject paths outside the configured root and cap reads at 1 MB by default. HTTP connectors require an explicit host allowlist, HTTPS outside loopback, bounded responses and remove credential-like query parameters from captured URLs.

## Distilled and turn-based ingestion

`memory/distill` can split long sessions into source-backed candidates. `mode: 'turns'` preserves each dialogue turn without model rewriting; `window: 1` includes the previous and next turn for context while `window: 0` stores only the current turn. Candidates created by model distillation remain `candidate` until `memory/review confirm`.

## Real-model answer evaluation

`answer/evaluate` retrieves evidence, optionally packs it into `evidenceTokenBudget` (default 0, unbounded), calls the host streaming model and evaluates the returned JSON answer/citations against the actual packed sources. The answer-level `tokenBudget` is separate from the evidence budget. Responses include `evidenceTokens`, `evidenceTruncated` and the packed evidence. Set `evidenceTokenBudget: 7000` explicitly for budget-matched evaluations. It is separate from deterministic extractive fixtures.

Run against an explicitly isolated host with a configured text model:

```bash
AGENTOS_CONTEXT_EVAL_URL=http://127.0.0.1:52119 \
AGENTOS_CONTEXT_EVAL_TOKEN="$DSH_SESSION_TOKEN" \
npm run verify:real-answer-quality
```

Without these variables the command reports `skipped`. If no text model is available it reports `unavailable`; neither case is a real-model quality result.
