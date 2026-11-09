import { estimateTokens } from './observability.js';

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

/** Pack ranked evidence into a hard token budget without replacing it with another source. */
export function packEvidence(hits, { tokenBudget = 7000 } = {}) {
  const items = [];
  let tokens = 0, truncated = false;
  for (const hit of hits ?? []) {
    if (tokens >= tokenBudget) { truncated = true; break; }
    const fitted = fitText(hit.content, tokenBudget - tokens);
    if (!fitted.text) { truncated = true; continue; }
    const row = { ...hit, content: fitted.text, metadata: { ...hit.metadata, evidenceTruncated: fitted.truncated || hit.metadata?.evidenceTruncated === true } };
    items.push(row);
    tokens += estimateTokens(fitted.text);
    truncated ||= fitted.truncated;
  }
  return { items, tokens, truncated };
}
