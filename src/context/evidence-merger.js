import { fuseRankings } from './retrieval.js';

/** Merge ranked channels without losing provenance. Optional plan metadata is attached to every hit. */
export function mergeEvidence(channels, options = {}) {
  const plan = options.plan;
  const input = [...(channels ?? [])];
  if (plan?.type === 'procedural') {
    const preferred = input.flatMap(channel => channel.hits ?? []).filter(hit => hit.layer === 'procedural');
    if (preferred.length) input.push({ mode: 'preferred-layer', weight: 0.12, limit: options.limit ?? 20, hits: preferred });
  }
  const ranked = fuseRankings(input, options);
  return ranked.map(row => ({
    ...row,
    metadata: {
      ...row.metadata,
      ...(plan ? {
        queryKind: plan.type ?? plan.kind,
        multiHop: plan.multiHop === true,
        entityHints: plan.entityHints ?? [],
        timeRange: plan.timeRange ?? null,
      } : {}),
    },
  }));
}
