/**
 * Cross-encoder-style reranking (OpenViking-inspired).
 * A deterministic token-interaction scorer approximates cross-encoder relevance
 * (term coverage + phrase/bigram interaction + proximity + IDF weighting) without
 * a neural model. An optional neural reranker provider can override the score
 * when configured; the deterministic scorer is always the safe fallback.
 */
import { tokenize } from './retrieval.js';

const clamp = (x, min = 0, max = 1) => Math.max(min, Math.min(max, x));

function bigrams(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length - 1; i++) out.push(tokens[i] + '_' + tokens[i + 1]);
  return out;
}

function idf(term, docFreq, total) {
  return Math.log(1 + (total - (docFreq.get(term) ?? 0) + 0.5) / ((docFreq.get(term) ?? 0) + 0.5));
}

export function crossEncoderScore(query, passage, corpusStats) {
  const q = tokenize(query);
  const p = tokenize(passage);
  if (!q.length || !p.length) return 0;
  const qUnique = [...new Set(q)];
  const pSet = new Set(p);
  const docFreq = corpusStats?.docFreq ?? new Map();
  const total = corpusStats?.total ?? 1;
  let weightedCover = 0, weightSum = 0;
  const positions = new Map();
  p.forEach((t, i) => { if (!positions.has(t)) positions.set(t, []); positions.get(t).push(i); });
  for (const t of qUnique) {
    const w = idf(t, docFreq, total);
    weightSum += w;
    if (pSet.has(t)) weightedCover += w;
  }
  const coverage = weightSum ? weightedCover / weightSum : 0;
  const qBigrams = [...new Set(bigrams(q))];
  const pBigramSet = new Set(bigrams(p));
  let biMatch = 0;
  for (const b of qBigrams) if (pBigramSet.has(b)) biMatch++;
  const phrase = qBigrams.length ? biMatch / qBigrams.length : 0;
  const matchedPos = qUnique.filter(t => positions.has(t)).map(t => positions.get(t)[0]).sort((a, b) => a - b);
  let proximity = 0;
  if (matchedPos.length >= 2) {
    const span = matchedPos[matchedPos.length - 1] - matchedPos[0] + 1;
    proximity = clamp(matchedPos.length / span);
  } else proximity = matchedPos.length ? 0.5 : 0;
  return clamp(0.5 * coverage + 0.3 * phrase + 0.2 * proximity);
}

export function buildCorpusStats(passages) {
  const docFreq = new Map();
  const list = passages ?? [];
  for (const text of list) {
    for (const t of new Set(tokenize(text))) docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
  }
  return { docFreq, total: Math.max(1, list.length) };
}

export async function rerank(query, hits, options = {}) {
  const list = Array.isArray(hits) ? hits : [];
  if (!list.length) return [];
  const neural = options.neuralReranker;
  if (typeof neural === 'function') {
    try {
      const scores = await neural(query, list.map(h => String(h.content ?? '')));
      if (Array.isArray(scores) && scores.length === list.length) {
        return list.map((h, i) => ({ ...h, score: clamp(Number(scores[i]) || 0), metadata: { ...h.metadata, rerank: 'neural', rerankScore: clamp(Number(scores[i]) || 0) } }))
          .sort((a, b) => b.score - a.score).slice(0, options.topK ?? list.length);
      }
    } catch { /* fall back to deterministic */ }
  }
  const stats = buildCorpusStats(list.map(h => String(h.content ?? '')));
  return list.map(h => {
    const ce = crossEncoderScore(query, String(h.content ?? ''), stats);
    const base = Number(h.score ?? 0);
    const blended = clamp(0.6 * ce + 0.4 * clamp(base));
    return { ...h, score: blended, metadata: { ...h.metadata, rerank: 'cross-encoder', rerankScore: ce } };
  }).sort((a, b) => b.score - a.score).slice(0, options.topK ?? list.length);
}
