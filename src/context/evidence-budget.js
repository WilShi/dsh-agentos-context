import { estimateTokens } from './observability.js';
import { tokenize } from './retrieval.js';
import { evaluateContentForMemory } from './content-trust.ts';

function fitText(text, budget) {
  const value = String(text ?? '');
  if (estimateTokens(value) <= budget) return { text: value, truncated: false };
  let low = 0, high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateTokens(value.slice(0, middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  let end = low;
  if (end > 0 && /[\uD800-\uDBFF]/u.test(value[end - 1])) end--;
  return { text: value.slice(0, Math.max(0, end)), truncated: true };
}

function relevantExcerpt(content, query, budget) {
  const text = String(content ?? '');
  if (estimateTokens(text) <= budget) return { text, truncated: false };
  const terms = new Set(tokenize(query));
  if (!terms.size || !text.includes('\n')) return fitText(text, budget);
  const lines = text.split('\n');
  const scored = lines.slice(1).map((line, index) => {
    const tokens = new Set(tokenize(line));
    let overlap = 0;
    for (const term of terms) if (tokens.has(term)) overlap++;
    return { line, index: index + 1, score: overlap };
  }).filter(row => row.line.trim() && row.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const selected = [];
  let used = 0;
  const add = (line, index) => {
    const cost = estimateTokens(line) + 1;
    if (used + cost > budget) return false;
    selected.push({ line, index });
    used += cost;
    return true;
  };
  add(lines[0], 0);
  for (const row of scored) add(row.line, row.index);
  if (!selected.length) return fitText(text, budget);
  selected.sort((a, b) => a.index - b.index);
  return { text: selected.map(row => row.line).join('\n'), truncated: true };
}

/** Pack ranked evidence into a hard token budget using query-relevant turns. */
export function packEvidence(hits, { tokenBudget = 7000, query = '' } = {}) {
  const source = hits ?? [];
  const trusted = source.map(hit => ({ hit, trust: evaluateContentForMemory({ origin: hit.metadata?.origin ?? hit.metadata?.sourceType ?? 'source', actorRole: hit.metadata?.actorRole ?? 'source', text: hit.content }) }));
  const filtered = trusted.filter(row => row.trust.quarantine);
  const filteredReasons = [...new Set(filtered.map(row => row.trust.reason).filter(Boolean))];
  const eligible = trusted.filter(row => row.trust.recallEligible).map(row => row.hit);
  if (tokenBudget <= 0) {
    const items = eligible;
    return { items, tokens: items.reduce((sum, row) => sum + estimateTokens(row.content), 0), truncated: false, filteredCount: filtered.length, filteredReasons };
  }
  const items = [];
  const perHitBudget = Math.max(256, Math.floor(tokenBudget / Math.max(1, Math.min(4, source.length))));
  let tokens = 0, truncated = false;
  for (const hit of eligible) {
    if (tokens >= tokenBudget) { truncated = true; break; }
    const budget = Math.min(perHitBudget, tokenBudget - tokens);
    if (budget < 32) { truncated = true; continue; }
    const excerpt = relevantExcerpt(hit.content, query, budget);
    const fitted = fitText(excerpt.text, budget);
    if (!fitted.text) { truncated = true; continue; }
    const row = { ...hit, content: fitted.text, metadata: { ...hit.metadata, evidenceTruncated: excerpt.truncated || fitted.truncated || hit.metadata?.evidenceTruncated === true } };
    items.push(row);
    tokens += estimateTokens(fitted.text);
    truncated ||= excerpt.truncated || fitted.truncated;
  }
  return { items, tokens, truncated, filteredCount: filtered.length, filteredReasons };
}
