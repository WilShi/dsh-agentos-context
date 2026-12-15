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

function matchBoundedLiteral(source, phrase, forbidden, { version = false, dotVersion = false } = {}) {
  if (!phrase || source.length > 131072 || phrase.length > 32768 || phrase.length > source.length) return false
  for (let offset = 0, attempts = 0; attempts < 64; attempts++) {
    const index = source.indexOf(phrase, offset)
    if (index < 0) return false
    const before = source[index - 1]
    if (index === 0 || !forbidden.test(before)) {
      let end = index + phrase.length
      if (version) while (/\d/u.test(source[end] ?? '')) end++
      const after = source[end]
      const dotSuffix = dotVersion && after === '.' && /\d/u.test(source[end + 1] ?? '')
      if ((after === undefined || !forbidden.test(after)) && !dotSuffix) return true
    }
    offset = index + 1
  }
  return false
}

function programmingAnswerMatch(answerText, expectedText) {
  const answer = String(answerText ?? '').toLowerCase(), expected = String(expectedText ?? '').trim().toLowerCase()
  const symbol = expected.match(/^([a-z_][a-z0-9_]*(?:\+{2}|#))(\d*)$/u)
  if (symbol) return matchBoundedLiteral(answer, expected, /[A-Za-z0-9_+#-]/u, { version: !symbol[2], dotVersion: true })
  if (/^[a-z_][a-z0-9_]*$/u.test(expected)) return matchBoundedLiteral(answer, expected, expected === 'c' ? /[A-Za-z0-9_+#-]/u : /[A-Za-z0-9_+#]/u)
  return null
}

function expectedAnswerMatches(answerText, expectedText) {
  const answer = normalized(answerText), expected = normalized(expectedText)
  const programmingMatch = programmingAnswerMatch(answerText, expectedText)
  if (programmingMatch !== null) return programmingMatch
  if (answer.includes(expected)) return true
  const hasDate = /\b\d{1,2}\s+[A-Za-z]+\s+\d{4}\b/u.test(expectedText) || /\b[A-Za-z]+\s+\d{1,2},?\s+\d{4}\b/u.test(expectedText)
  if (!hasDate) return false
  const compactDate = value => normalized(value).replace(/[,\u2013\u2014]/gu, ' ').replace(/\s+/gu, ' ').trim()
  const variants = [expectedText.replace(/\b(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\b/u, '$2 $1 $3'), expectedText.replace(/\b([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})\b/u, '$2 $1 $3')]
  return variants.some(variant => variant !== expectedText && compactDate(answerText).includes(compactDate(variant)))
}

function includesBoundedPhrase(source, phrase) {
  if (!phrase || source.length > 131072 || phrase.length > 32768) return false
  return matchBoundedLiteral(source, phrase, /[A-Za-z0-9_]/u)
}

export function evaluateAnswerEvidence({ answer, citations = [], sources = {}, expectedAnswer, tokenBudget = 1600 }) {
  const answerText = String(answer ?? '');
  const sentences = answerText.split(/[\n。！？.!?]+/u).map(value => value.trim()).filter(Boolean);
  const sourceById = sources instanceof Map ? sources : new Map(Object.entries(sources));
  let supportedCitations = 0;
  for (const citation of citations) {
    const source = sourceById.get(citation.id) ?? sourceById.get(citation.sourceId);
    const sourceText = typeof source === 'string' ? source : source?.metadata?.contextText ?? (source?.metadata?.sourceHeader ? source.metadata.sourceHeader + '\n' : '') + (source?.source?.content ?? source?.content ?? source?.quote);
    if (sourceText && normalized(sourceText).includes(normalized(citation.quote))) supportedCitations++;
  }
  const supportCache = new Map()
  const supports = sentence => {
    if (supportCache.has(sentence)) return supportCache.get(sentence)
    const result = citations.some(citation => {
    const source = sourceById.get(citation.id) ?? sourceById.get(citation.sourceId);
    const sourceText = typeof source === 'string' ? source : source?.metadata?.contextText ?? (source?.metadata?.sourceHeader ? source.metadata.sourceHeader + '\n' : '') + (source?.source?.content ?? source?.content ?? source?.quote);
    const normalizedSentence = normalized(sentence)
    const withoutLeadingArticle = normalized(sentence.replace(/^(?:a|an|the)\s+/iu, ''))
    const normalizedSource = normalized(sourceText)
    return sourceText && (includesBoundedPhrase(normalizedSource, normalizedSentence) || (withoutLeadingArticle !== normalizedSentence && includesBoundedPhrase(normalizedSource, withoutLeadingArticle)));
    })
    supportCache.set(sentence, result)
    return result
  }
  const claims = sentences.flatMap(sentence => {
    if (supports(sentence)) return [sentence];
    const parts = [];
    let remainder = sentence;
    for (const match of sentence.matchAll(/（([^（）]+)）|\(([^()]+)\)/gu)) {
      const inner = (match[1] ?? match[2] ?? '').trim();
      if (inner) parts.push(inner);
      remainder = remainder.replace(match[0], ' ');
    }
    for (const part of remainder.split(/\s+\/\s+/u)) {
      const value = part.trim();
      if (value) parts.push(value);
    }
    return parts.length > 1 ? parts : [sentence];
  });
  const supportedSentences = claims.filter(supports);
  const expected = Array.isArray(expectedAnswer) ? expectedAnswer : expectedAnswer ? [expectedAnswer] : [];
  const answerAccuracy = expected.length ? (expected.some(value => expectedAnswerMatches(answerText, value)) ? 1 : 0) : null;
  return {
    answerAccuracy,
    citationSupportRate: citations.length ? supportedCitations / citations.length : 0,
    unsupportedClaims: Math.max(0, claims.length - supportedSentences.length),
    answerTokens: estimateTokens(answerText),
    budgetExceeded: estimateTokens(answerText) > tokenBudget,
    citations: citations.length,
  };
}

export function parseModelAnswer(output) {
  const text = String(output ?? '').trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '');
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw Object.assign(new Error('Model answer is not JSON'), { code: 'ANSWER_FORMAT_INVALID' });
  const parsed = JSON.parse(text.slice(start, end + 1));
  if (typeof parsed.answer !== 'string' || !Array.isArray(parsed.citations)) throw Object.assign(new Error('Model answer requires answer and citations'), { code: 'ANSWER_FORMAT_INVALID' });
  const citations = parsed.citations.filter(row => row && typeof row.id === 'string' && typeof row.quote === 'string').map(row => ({ id: row.id, quote: row.quote, sourceId: row.sourceId }));
  return { text: parsed.answer, citations };
}

export function evaluateModelAnswer({ output, sources = {}, expectedAnswer, tokenBudget = 1600 }) {
  const parsed = parseModelAnswer(output);
  return { ...parsed, evaluation: evaluateAnswerEvidence({ answer: parsed.text, citations: parsed.citations, sources, expectedAnswer, tokenBudget }) };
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
