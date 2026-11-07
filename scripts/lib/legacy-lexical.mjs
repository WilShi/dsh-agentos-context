// Faithful mirror of the shipped lexical retrieval scoring in
// src/context/service.js (v0.8.2), copied here so the offline benchmark can
// rank session memories without booting SQLite, the host plugin, or any model.
//
// Mirrored pieces (line numbers refer to src/context/service.js at v0.8.2):
//   - lexicalLegacyScore        L57-L64
//   - MEMORY_STOP_WORDS         L65
//   - lexicalTerms              L66-L80
//   - rankOf                    L110-L117 (layerBoost/importance/recency/fusion terms)
//   - per-candidate scoring     L287-L292
// If service.js changes, this file must be updated in the same commit.

export const MEMORY_STOP_WORDS = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'by', 'can', 'could', 'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'how', 'if', 'in', 'into', 'is', 'it', 'its', 'may', 'might', 'of', 'on', 'or', 'should', 'that', 'the', 'their', 'them', 'there', 'these', 'they', 'this', 'those', 'to', 'was', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with', 'would']);

export function lexicalTerms(query) {
  const normalized = String(query ?? '').normalize('NFKC').toLocaleLowerCase();
  const terms = new Set();
  for (const term of normalized.split(/[^\p{L}\p{N}]+/u)) {
    if (term.length < 2 || term.length > 64 || MEMORY_STOP_WORDS.has(term)) continue;
    terms.add(term);
    if (/^[a-z]+ies$/u.test(term) && term.length > 4) terms.add(term.slice(0, -3) + 'y');
    else if (/^[a-z]+s$/u.test(term) && term.length > 3 && !term.endsWith('ss')) terms.add(term.slice(0, -1));
  }
  for (const run of normalized.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (run.length <= 16) terms.add(run);
    for (let index = 0; index < run.length - 1; index++) terms.add(run.slice(index, index + 2));
  }
  return [...terms].sort((a, b) => b.length - a.length).slice(0, 24);
}

export function lexicalLegacyScore(query, content) {
  const q = String(query ?? '').normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
  const text = String(content ?? '').normalize('NFKC').toLocaleLowerCase();
  if (!q || !text) return 0;
  if (text.includes(q)) return 0.8;
  const terms = new Set(q.split(/[^\p{L}\p{N}]+/u).filter((term) => term.length >= 2 && term.length <= 32));
  for (const run of q.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    for (let index = 0; index < run.length - 1; index++) terms.add(run.slice(index, index + 2));
  }
  if (!terms.size) return 0;
  let matches = 0;
  for (const term of terms) if (text.includes(term)) matches++;
  return matches ? Math.min(0.79, 0.35 + 0.45 * matches / terms.size) : 0;
}

// service.js L110-L117; importance/layer defaults match a semantic-layer memory
// with default importance 0.5. recency is 0 for LoCoMo (2023 sessions).
export function legacyRankScore(score, options = {}) {
  const layerBoost = { working: 0.08, episodic: 0.05, semantic: 0.03, procedural: 0.06 }[options.layer ?? 'semantic'] ?? 0.03;
  const importance = typeof options.importance === 'number' ? Math.max(0, Math.min(1, options.importance)) : 0.5;
  const recordedAt = typeof options.recordedAt === 'number' ? options.recordedAt : null;
  const age = recordedAt === null ? Number.POSITIVE_INFINITY : Math.max(0, (options.now ?? Date.now()) - recordedAt);
  const recency = Math.max(0, 1 - age / (1000 * 60 * 60 * 24 * 90));
  const fusionBonus = Math.min(0.1, Math.max(0, (options.modes ?? 1) - 1) * 0.04);
  return Math.min(1.25, score + fusionBonus + importance * 0.08 + recency * 0.03 + layerBoost);
}

// service.js L287-L292, single-mode lexical path (one candidate per memory id).
export function scoreLegacyMemory(query, memory) {
  const terms = lexicalTerms(query);
  const normalizedQuery = String(query ?? '').normalize('NFKC').toLocaleLowerCase();
  const content = String(memory.content ?? '').normalize('NFKC').toLocaleLowerCase();
  const matched = terms.filter((term) => content.includes(term)).length;
  const score = content.includes(normalizedQuery) ? 0.8 : (matched ? Math.min(0.79, 0.35 + 0.44 * matched / Math.max(1, terms.length)) : 0);
  const rankScore = score ? legacyRankScore(score, { recordedAt: memory.recordedAt, importance: memory.importance, layer: memory.layer }) : 0;
  return { score, rankScore };
}

export function rankLegacy(query, memories, limit = 10) {
  const scored = [];
  for (const memory of memories) {
    const { score, rankScore } = scoreLegacyMemory(query, memory);
    if (!score || score < 0.3) continue; // service.js default threshold
    scored.push({ id: memory.id, score, rankScore });
  }
  scored.sort((a, b) => (b.rankScore - a.rankScore) || (b.score - a.score) || (a.id < b.id ? -1 : 1));
  return scored.slice(0, limit);
}
