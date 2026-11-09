/** MemoryRecord v2: bilingual, source-backed and lifecycle-aware. */
const KINDS = new Set(['fact', 'decision', 'preference', 'constraint', 'outcome', 'plan', 'note']);
const LAYERS = new Set(['working', 'episodic', 'semantic', 'procedural']);
const LIFECYCLES = new Set(['active', 'candidate', 'retired']);

export function detectMemoryLanguage(value) {
  const text = String(value ?? '');
  const han = (text.match(/\p{Script=Han}/gu) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  if (han === 0 && latin === 0) return 'unknown';
  if (han > 0 && latin > 0) return 'mixed';
  return han > 0 ? 'zh' : 'en';
}

function clamp(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
}

function timestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function evidenceFor(sourceText, candidate) {
  const source = String(sourceText ?? '');
  const quote = typeof candidate?.quote === 'string' && candidate.quote.length > 0 && source.includes(candidate.quote)
    ? candidate.quote
    : null;
  return {
    quote: quote ?? source.slice(0, 2000),
    exact: quote !== null,
    sourceExcerpt: quote === null,
  };
}

export function normalizeMemoryRecord(input, sourceText) {
  if (!input || typeof input !== 'object') return null;
  const content = typeof input.content === 'string' ? input.content.trim() : '';
  if (!content) return null;
  const layer = LAYERS.has(input.layer) ? input.layer : 'semantic';
  const lifecycle = LIFECYCLES.has(input.lifecycle) ? input.lifecycle : 'active';
  const validFrom = timestamp(input.validFrom);
  const validTo = timestamp(input.validTo);
  const invalidInterval = validFrom !== null && validTo !== null && validFrom >= validTo;
  return {
    schemaVersion: 'agentos-memory/v2',
    content: content.slice(0, 1200),
    kind: KINDS.has(input.kind) ? input.kind : 'fact',
    layer,
    lifecycle: invalidInterval ? 'candidate' : lifecycle,
    language: input.language ?? detectMemoryLanguage(content),
    importance: clamp(input.importance, layer === 'procedural' ? 0.8 : 0.7),
    confidence: clamp(input.confidence, 0.5),
    derived: input.derived === true || input.distilled === true,
    ...(input.distilled !== undefined ? { distilled: input.distilled === true } : {}),
    ...(input.localFallback ? { localFallback: true } : {}),
    ...(input.fallbackReason ? { fallbackReason: input.fallbackReason } : {}),
    ...(input.normalizeKey ? { normalizeKey: input.normalizeKey } : {}),
    evidence: evidenceFor(sourceText, input.evidence),
    ...(validFrom !== null ? { validFrom } : {}),
    ...(validTo !== null ? { validTo: validFrom === null ? 0 : validTo } : {}),
    ...(invalidInterval ? { validityError: 'INVALID_INTERVAL' } : {}),
  };
}

export function normalizeDistilledEnvelope(envelope, sourceText) {
  const memories = (Array.isArray(envelope?.memories) ? envelope.memories : [])
    .map(memory => normalizeMemoryRecord({ ...memory, distilled: true }, sourceText))
    .filter(Boolean)
    .slice(0, 12);
  const entities = (Array.isArray(envelope?.entities) ? envelope.entities : [])
    .filter(entity => entity && typeof entity.name === 'string' && entity.name.trim())
    .slice(0, 12);
  const names = new Set(entities.map(entity => entity.name));
  const relations = (Array.isArray(envelope?.relations) ? envelope.relations : [])
    .filter(relation => relation && names.has(relation.subject) && names.has(relation.object)
      && relation.subject !== relation.object && typeof relation.quote === 'string'
      && relation.quote.length > 0 && String(sourceText).includes(relation.quote))
    .slice(0, 12);
  return { memories, entities, relations };
}
