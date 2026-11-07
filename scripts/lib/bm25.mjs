// Harness-local BM25 reference ranker.
//
// This is NOT the production retrieval module. It exists so the benchmark can
// prove that (a) the harness discriminates between a weak and a stronger ranker
// and (b) the improved src/context/retrieval.js module has a number to beat.
// Without it, a "legacy only" run cannot show whether the harness is sensitive.
//
// Tokenization deliberately matches lexicalTerms() (lowercase NFKC, latin words
// with light stemming, CJK bigrams) so score differences come from ranking, not
// from a different tokenizer.

import { MEMORY_STOP_WORDS } from './legacy-lexical.mjs';

export function tokenize(text) {
  const normalized = String(text ?? '').normalize('NFKC').toLocaleLowerCase();
  const tokens = [];
  for (const term of normalized.split(/[^\p{L}\p{N}]+/u)) {
    if (!term) continue;
    if (/^[a-z]+$/u.test(term)) {
      if (term.length < 2) continue;
      if (MEMORY_STOP_WORDS.has(term)) continue;
      tokens.push(term);
      if (/^[a-z]+ies$/u.test(term) && term.length > 4) tokens.push(term.slice(0, -3) + 'y');
      else if (/^[a-z]+s$/u.test(term) && term.length > 3 && !term.endsWith('ss')) tokens.push(term.slice(0, -1));
    } else if (/^\p{Script=Han}+$/u.test(term)) {
      if (term.length === 1) tokens.push(term);
      for (let index = 0; index < term.length - 1; index++) tokens.push(term.slice(index, index + 2));
    } else if (term.length >= 2) {
      tokens.push(term);
    }
  }
  return tokens;
}

export function createBm25Index(memories, options = {}) {
  const k1 = options.k1 ?? 1.2;
  const b = options.b ?? 0.75;
  const docs = [];
  const df = new Map();
  let totalLength = 0;
  for (const memory of memories) {
    const tokens = tokenize(memory.content);
    const tf = new Map();
    for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    for (const token of tf.keys()) df.set(token, (df.get(token) ?? 0) + 1);
    totalLength += tokens.length;
    docs.push({ id: memory.id, memory, tf, length: tokens.length });
  }
  const averageLength = docs.length ? totalLength / docs.length : 0;
  const idf = (token) => {
    const n = docs.length;
    const d = df.get(token) ?? 0;
    return Math.log(1 + (n - d + 0.5) / (d + 0.5));
  };
  return {
    size: docs.length,
    averageLength,
    search(query, limit = 10) {
      const queryTokens = [...new Set(tokenize(query))];
      const scored = [];
      for (const doc of docs) {
        let score = 0;
        for (const token of queryTokens) {
          const frequency = doc.tf.get(token);
          if (!frequency) continue;
          const denominator = frequency + k1 * (1 - b + b * (averageLength ? doc.length / averageLength : 0));
          score += idf(token) * (frequency * (k1 + 1)) / (denominator || 1);
        }
        if (score > 0) scored.push({ id: doc.id, score, rankScore: score });
      }
      scored.sort((a, b2) => (b2.score - a.score) || (a.id < b2.id ? -1 : 1));
      return scored.slice(0, limit);
    },
  };
}
