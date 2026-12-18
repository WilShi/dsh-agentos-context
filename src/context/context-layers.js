/**
 * L0/L1/L2 hierarchical context layers (OpenViking-inspired).
 * L0 abstract (~256 chars): quick relevance filtering / vector retrieval.
 * L1 overview (~4000 chars): navigation and rerank before loading full text.
 * L2 detail: full original content, loaded on demand.
 * Deterministic extractive summaries preserve complete sentences (no model
 * required for the baseline); a host model may refine them later.
 */
export const LAYER = Object.freeze({ ABSTRACT: 'L0', OVERVIEW: 'L1', DETAIL: 'L2' });
export const DEFAULT_ABSTRACT_CHARS = 256;
export const DEFAULT_OVERVIEW_CHARS = 4000;

export function splitSentences(text) {
  return String(text ?? '').split(/(?<=[。！？!?；;])\s*|(?<=\.)\s+|\n+/u).map(s => s.trim()).filter(Boolean);
}

function takeLeading(sentences, maxChars) {
  let out = '';
  for (const s of sentences) {
    const next = out ? out + ' ' + s : s;
    if (next.length > maxChars) { if (!out) out = s; break; }
    out = next;
  }
  return out;
}

const STOP = new Set(['the','a','an','and','or','of','to','in','is','are','was','were','for','on','with','that','this','it','as','at','by','be','from']);
function contentWords(sentence) {
  return String(sentence).normalize('NFKC').toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 2 && !STOP.has(w));
}

export function generateAbstract(text, maxChars = DEFAULT_ABSTRACT_CHARS) {
  const sentences = splitSentences(text);
  if (!sentences.length) return '';
  return takeLeading(sentences, Math.max(1, maxChars));
}

export function generateOverview(text, maxChars = DEFAULT_OVERVIEW_CHARS) {
  const sentences = splitSentences(text);
  if (!sentences.length) return '';
  const budget = Math.max(1, maxChars);
  if (sentences.join(' ').length <= budget) return sentences.join(' ');
  const freq = new Map();
  const words = sentences.map(contentWords);
  for (const ws of words) for (const w of ws) freq.set(w, (freq.get(w) ?? 0) + 1);
  const scored = sentences.map((s, i) => {
    const ws = words[i];
    const density = ws.length ? ws.reduce((sum, w) => sum + (freq.get(w) ?? 0), 0) / ws.length : 0;
    const position = i === 0 ? 1.5 : i === sentences.length - 1 ? 0.6 : 1;
    return { s, i, score: density * position * (ws.length >= 3 ? 1 : 0.5) };
  });
  const picked = [];
  let used = 0;
  for (const { s, i } of [...scored].sort((a, b) => b.score - a.score)) {
    const add = (picked.length ? 1 : 0) + s.length;
    if (used + add > budget) continue;
    picked.push({ s, i }); used += add;
  }
  if (!picked.length) return takeLeading(sentences, budget);
  return picked.sort((a, b) => a.i - b.i).map(x => x.s).join(' ');
}

export function layerView(item, layer = LAYER.OVERVIEW) {
  const content = String(item?.content ?? '');
  if (layer === LAYER.DETAIL) return { layer: LAYER.DETAIL, text: content, truncated: false };
  if (layer === LAYER.ABSTRACT) {
    const text = String(item?.abstract ?? '') || generateAbstract(content);
    return { layer: LAYER.ABSTRACT, text, truncated: text.length < content.length };
  }
  const text = String(item?.overview ?? '') || generateOverview(content);
  return { layer: LAYER.OVERVIEW, text, truncated: text.length < content.length };
}
