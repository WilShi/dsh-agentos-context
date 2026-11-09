/** Offline evaluation of whether retrieved procedural experience is actually used. */
import { planQuery } from './query-planner.js';
import { tokenize } from './retrieval.js';

const normalized = value => String(value ?? '').normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
const layerOf = row => row?.layer ?? row?.memory?.layer ?? row?.metadata?.layer;
const textOf = row => typeof row === 'string' ? row : row?.content ?? row?.quote ?? row?.text ?? row?.memory?.content ?? '';
const citationQuote = citation => typeof citation === 'string' ? '' : citation?.quote ?? citation?.text ?? citation?.content ?? '';
const citationIds = citation => typeof citation === 'string'
  ? [citation]
  : [citation?.id, citation?.sourceId, citation?.memoryId].filter(value => typeof value === 'string' && value);

/** Procedural labels remain visible even when another query label has priority. */
export function isProceduralQuery(query, plan) {
  if (plan?.type === 'procedural' || plan?.labels?.includes?.('procedural')) return true;
  if (plan) return false;
  return planQuery(query).labels.includes('procedural');
}

function sourceIndex(sources, hits) {
  const index = new Map();
  const add = (key, value) => {
    if (typeof key === 'string' && key && value !== undefined && value !== null) index.set(key, value);
  };
  for (const hit of hits) {
    add(hit?.id, hit);
    add(hit?.sourceId, hit);
    add(hit?.source?.id, hit);
  }
  const entries = sources instanceof Map
    ? [...sources.entries()]
    : Array.isArray(sources)
      ? sources.map(source => [source?.id ?? source?.sourceId, source])
      : Object.entries(sources ?? {});
  for (const [key, source] of entries) {
    add(key, source);
    add(source?.id, source);
    add(source?.sourceId, source);
    add(source?.memory?.id, source);
  }
  return index;
}

function resolvedSources(citation, index) {
  const values = [];
  for (const id of citationIds(citation)) {
    const value = index.get(id);
    if (value !== undefined && !values.includes(value)) values.push(value);
  }
  return values;
}

function appearsInAnswer(citation, answer, sources) {
  if (!answer) return false;
  const quote = normalized(citationQuote(citation));
  if (quote && answer.includes(quote)) return true;
  if (typeof citation === 'object' && citation !== null) {
    const marker = normalized(citation.marker ?? citation.label);
    if (marker && answer.includes(marker)) return true;
    if (Number.isSafeInteger(citation.index) && new RegExp('\\[\\s*' + citation.index + '\\s*\\]', 'u').test(answer)) return true;
  }
  for (const id of citationIds(citation)) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    if (new RegExp('(?:\\[|【|（|\()\\s*(?:#)?' + escaped + '\\s*(?:\\]|】|）|\))', 'iu').test(answer)) return true;
  }
  // Some answer composers omit quote but reproduce the complete source verbatim.
  return sources.some(source => {
    const text = normalized(textOf(source));
    return text.length > 0 && answer.includes(text);
  });
}

function supportedCitation(citation, sources) {
  const quote = normalized(citationQuote(citation));
  if (!quote) return false;
  return sources.some(source => normalized(textOf(source)).includes(quote));
}

function stepText(step) {
  return typeof step === 'string' ? step : step?.text ?? step?.content ?? step?.step ?? step?.description ?? '';
}

const STEP_STOP = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'in', 'into', 'of', 'on', 'or', 'the', 'to', 'with']);
function englishStepTerms(value) {
  return new Set((normalized(value).match(/[a-z0-9]+/gu) ?? [])
    .filter(term => term.length > 1 && !STEP_STOP.has(term))
    .map(term => term.length > 4 && /ies$/u.test(term) ? term.slice(0, -3) + 'y' : term.length > 4 && /s$/u.test(term) && !term.endsWith('ss') ? term.slice(0, -1) : term));
}
function overlap(expected, answer) {
  if (!expected.size) return 0;
  let shared = 0;
  for (const term of expected) if (answer.has(term)) shared++;
  return shared / expected.size;
}

function coversStep(step, answer, threshold) {
  const expected = normalized(stepText(step));
  if (!expected || !answer) return false;
  if (answer.includes(expected)) return true;
  // Raw lexical terms avoid diluting a paraphrase with phrase/stem features;
  // the general tokenizer supplies CJK bigrams and technical identifiers.
  if (overlap(englishStepTerms(expected), englishStepTerms(answer)) >= threshold) return true;
  const expectedTerms = new Set(tokenize(expected));
  return overlap(expectedTerms, new Set(tokenize(answer))) >= threshold;
}

/**
 * Evaluate one query. retrieved means a procedural hit exists; used additionally
 * requires an answer-visible citation to that procedural hit/source.
 */
export function evaluateProceduralExperience({
  query = '',
  plan,
  hits = [],
  answer = '',
  citations = [],
  sources = {},
  expectedSteps = [],
  stepMatchThreshold = .6,
} = {}) {
  const procedural = isProceduralQuery(query, plan);
  const rows = Array.isArray(hits) ? hits.filter(Boolean) : [];
  const cited = Array.isArray(citations) ? citations.filter(Boolean) : [];
  if (!procedural) {
    return { procedural: false, retrieved: false, used: false, stepCoverage: 0, citationSupportRate: 0, proceduralHitCount: 0, usedCitationCount: 0, expectedStepCount: 0, coveredSteps: 0, coveredStepIndices: [] };
  }

  const proceduralHits = rows.filter(hit => layerOf(hit) === 'procedural');
  const retrieved = proceduralHits.length > 0;
  const index = sourceIndex(sources, rows);
  const answerText = normalized(answer);
  let supported = 0;
  let usedCitationCount = 0;
  for (const citation of cited) {
    const resolved = resolvedSources(citation, index);
    const isProceduralCitation = resolved.some(source => layerOf(source) === 'procedural');
    if (isProceduralCitation && appearsInAnswer(citation, answerText, resolved)) usedCitationCount++;
    if (supportedCitation(citation, resolved)) supported++;
  }

  const expected = (Array.isArray(expectedSteps) ? expectedSteps : [expectedSteps])
    .map((step, index) => ({ step, index, text: normalized(stepText(step)) }))
    .filter(item => item.text);
  const threshold = Number.isFinite(stepMatchThreshold) ? Math.max(0, Math.min(1, stepMatchThreshold)) : .6;
  const coveredStepIndices = expected.filter(item => coversStep(item.step, answerText, threshold)).map(item => item.index);
  return {
    procedural: true,
    retrieved,
    used: retrieved && usedCitationCount > 0,
    stepCoverage: expected.length ? coveredStepIndices.length / expected.length : 0,
    citationSupportRate: cited.length ? supported / cited.length : 0,
    proceduralHitCount: proceduralHits.length,
    usedCitationCount,
    expectedStepCount: expected.length,
    coveredSteps: coveredStepIndices.length,
    coveredStepIndices,
  };
}

export const evaluateProceduralUsage = evaluateProceduralExperience;
export const evaluateProceduralUse = evaluateProceduralExperience;
