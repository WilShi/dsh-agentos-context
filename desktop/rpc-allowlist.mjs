export const RENDERER_RPC_METHODS = new Set([
  'assistant/chat', 'assistant/confirm', 'bootstrap', 'scopes', 'memories', 'memory', 'versions', 'entities', 'graph', 'reviews', 'schema', 'usage', 'changes', 'documents', 'documents/search', 'document/chunks', 'document/layers', 'mental-models/list', 'context/fs', 'document/upload', 'document/reindex', 'document/delete', 'documents/delete', 'consolidation/run', 'answer/judge', 'answer/evaluate', 'sources/list', 'sources/recommendations', 'sources/grant-directory', 'sources/revoke-directory', 'sources/grant-cloud', 'tasks/list', 'devices/list', 'experiments/list', 'decisions/list', 'experiments/candidate', 'runtime/get', 'runtime/control', 'ops/health', 'memory/save', 'memory/search', 'memory/export', 'memory/import', 'memory/distill', 'memory/revise', 'memory/invalidate', 'memory/review', 'memory/transition', 'memory/retire', 'entity/create', 'entity/merge', 'relation/create', 'relation/review', 'schema/check', 'usage/policy', 'models', 'models/retire', 'verify-key', 'metrics',
])
export function isRendererRpcMethodAllowed(method) {
  if (typeof method !== 'string') return false
  const normalized = method.replace(/^agentos-context\/v1\//u, '')
  return RENDERER_RPC_METHODS.has(normalized)
}
