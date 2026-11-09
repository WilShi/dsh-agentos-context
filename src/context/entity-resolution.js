import { normalizeKey } from '../fallback-extractor.js';

/** Return stable canonical groups for name/alias resolution. */
export function groupEntitiesForResolution(entities) {
  const groups = new Map(), index = new Map();
  let nextId = 0;
  for (const entity of entities ?? []) {
    if (!entity || typeof entity.id !== 'string' || typeof entity.name !== 'string' || typeof entity.type !== 'string') continue;
    const keys = [entity.name, ...(Array.isArray(entity.aliases) ? entity.aliases : [])]
      .map(normalizeKey).filter(Boolean);
    let group;
    for (const key of keys) {
      if (index.has(key)) { group = index.get(key); break; }
    }
    if (!group) {
      group = { key: entity.type + '\0' + (keys[0] ?? normalizeKey(entity.name)), type: entity.type, canonical: entity, members: [] };
      groups.set(nextId++, group);
    }
    group.members.push(entity);
    for (const key of keys) index.set(key, group);
  }
  return [...groups.values()].filter(group => group.members.length > 1);
}

export function resolveEntityDuplicates(store, scopeId, reason = 'Automatic entity normalization') {
  const groups = groupEntitiesForResolution(store.listEntities({ scopeId, limit: 500 }));
  const results = [];
  for (const group of groups) {
    const members = [...group.members].sort((a, b) => (a.recordedAt ?? 0) - (b.recordedAt ?? 0) || String(a.id).localeCompare(String(b.id)));
    let canonical = members[0];
    const mergedIds = [];
    for (const duplicate of members.slice(1)) {
      if (duplicate.type !== canonical.type || duplicate.id === canonical.id) continue;
      canonical = store.mergeEntities({
        scopeId,
        keepId: canonical.id,
        mergeId: duplicate.id,
        keepRevision: canonical.revision,
        mergeRevision: duplicate.revision,
        reason,
      });
      mergedIds.push(duplicate.id);
    }
    results.push({ keepId: canonical.id, mergedIds, revision: canonical.revision, type: canonical.type });
  }
  return results;
}
