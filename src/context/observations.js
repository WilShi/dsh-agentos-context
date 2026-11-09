import { createHash } from 'node:crypto';
import { normalizeKey } from '../fallback-extractor.js';
import { detectMemoryLanguage } from './memory-record.js';

const FAILURE = /(?:失败|错误|异常|崩溃|报错|failed|failure|error|exception|crash|broken|unable)/iu;
const KIND_OBSERVATION = { preference: 'preference-trend', decision: 'decision-pattern', outcome: 'repeated-outcome' };

function observationType(members) {
  const kind = members[0]?.kind;
  if (kind === 'outcome' && members.some(row => FAILURE.test(row.content))) return 'repeated-failure';
  return KIND_OBSERVATION[kind] ?? 'repeated-fact';
}
function observationKind(type, fallback) {
  if (type === 'repeated-failure' || type === 'repeated-outcome') return 'outcome';
  if (type === 'preference-trend') return 'preference';
  if (type === 'decision-pattern') return 'decision';
  return fallback ?? 'fact';
}
function observationLayer(type) {
  return type === 'repeated-failure' || type === 'repeated-outcome' ? 'episodic' : 'semantic';
}

export function deriveObservations(memories, options = {}) {
  const groups = new Map();
  for (const memory of memories ?? []) {
    if (!memory || memory.lifecycle !== 'active' || typeof memory.content !== 'string') continue;
    const key = normalizeKey(memory.content);
    if (!key) continue;
    const group = groups.get(key) ?? [];
    group.push(memory);
    groups.set(key, group);
  }
  const observations = [];
  for (const members of groups.values()) {
    const ids = [...new Set(members.map(row => row.id).filter(Boolean))];
    if (ids.length < 2) continue;
    const type = observationType(members);
    const content = members[0].content.trim();
    const language = detectMemoryLanguage(content);
    const sourceContent = members.slice(0, 3).map(row => row.content).join('\n---\n').slice(0, 3000);
    const evidenceCount = ids.length;
    const text = language === 'zh'
      ? '反复出现 ' + evidenceCount + ' 次：' + content
      : 'Repeated ' + evidenceCount + ' times: ' + content;
    const kind = observationKind(type, members[0].kind);
    const layer = observationLayer(type);
    const idempotencyKey = 'observation:' + createHash('sha256').update(type + '|' + normalizeKey(content)).digest('hex');
    observations.push({
      content: text,
      kind,
      layer,
      lifecycle: 'candidate',
      importance: Math.max(...members.map(row => Number(row.importance ?? 0.5)), 0.5),
      confidence: Math.min(0.8, 0.35 + evidenceCount * 0.1),
      derived: true,
      language,
      sourceType: 'observation',
      observationType: type,
      derivedFrom: ids,
      evidenceCount,
      idempotencyKey,
      sourceContent,
    });
    if (observations.length >= (options.limit ?? 20) * 4) break;
  }
  return observations.sort((a, b) => b.evidenceCount - a.evidenceCount).slice(0, options.limit ?? 20);
}
