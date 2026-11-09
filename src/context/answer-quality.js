import { estimateTokens } from './observability.js';

function normalized(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

export function composeEvidenceAnswer(hits, options = {}) {
  const evidence = (hits ?? []).slice(0, options.maxItems ?? 3).map(row => ({
    id: row.id,
    scopeId: row.scopeId,
    sourceId: row.sourceId ?? row.source?.id,
    state: row.state,
    quote: row.metadata?.evidence?.quote ?? row.content,
  }));
  return {
    text: evidence.map(row => row.quote).join('\n'),
    citations: evidence.map(row => ({ id: row.id, sourceId: row.sourceId, quote: row.quote })),
    evidence,
  };
}

export function evaluateAnswerEvidence({ answer, citations = [], sources = {}, expectedAnswer, tokenBudget = 1600 }) {
  const answerText = String(answer ?? '');
  const sentences = answerText.split(/[\n。！？.!?]+/u).map(value => value.trim()).filter(Boolean);
  const sourceById = sources instanceof Map ? sources : new Map(Object.entries(sources));
  let supportedCitations = 0;
  for (const citation of citations) {
    const source = sourceById.get(citation.id) ?? sourceById.get(citation.sourceId);
    const sourceText = typeof source === 'string' ? source : source?.content ?? source?.quote;
    if (sourceText && normalized(sourceText).includes(normalized(citation.quote))) supportedCitations++;
  }
  const supportedSentences = sentences.filter(sentence => citations.some(citation => {
    const source = sourceById.get(citation.id) ?? sourceById.get(citation.sourceId);
    const sourceText = typeof source === 'string' ? source : source?.content ?? source?.quote;
    return sourceText && normalized(sourceText).includes(normalized(sentence));
  }));
  const expected = Array.isArray(expectedAnswer) ? expectedAnswer : expectedAnswer ? [expectedAnswer] : [];
  const answerAccuracy = expected.length ? (expected.some(value => normalized(answerText).includes(normalized(value))) ? 1 : 0) : null;
  return {
    answerAccuracy,
    citationSupportRate: citations.length ? supportedCitations / citations.length : 0,
    unsupportedClaims: Math.max(0, sentences.length - supportedSentences.length),
    answerTokens: estimateTokens(answerText),
    budgetExceeded: estimateTokens(answerText) > tokenBudget,
    citations: citations.length,
  };
}

export function summarizeAnswerQuality(rows) {
  const count = rows.length || 1;
  return {
    count: rows.length,
    answerAccuracy: rows.reduce((sum, row) => sum + (row.answerAccuracy ?? 0), 0) / count,
    citationSupportRate: rows.reduce((sum, row) => sum + row.citationSupportRate, 0) / count,
    unsupportedClaims: rows.reduce((sum, row) => sum + row.unsupportedClaims, 0),
    answerTokens: Math.round(rows.reduce((sum, row) => sum + row.answerTokens, 0) / count),
    budgetExceeded: rows.some(row => row.budgetExceeded),
  };
}
