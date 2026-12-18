/**
 * Mental models: living standing documents (OpenViking-inspired).
 * Each model synthesizes related active memories into a coherent standing
 * summary backed by evidence. revision is a hash of the source memories, so
 * the document is automatically invalidated/rewritten when its sources change.
 */
import { createHash } from 'node:crypto';
import { generateOverview } from './context-layers.js';
import { detectMemoryLanguage } from './memory-record.js';

const KIND_TOPIC = { preference: '用户偏好', decision: '决策记录', outcome: '经验与结果', fact: '事实知识', constraint: '约束条件', plan: '计划', note: '笔记' };

export function deriveMentalModels(memories, options = {}) {
  const active = (memories ?? []).filter(m => m && m.lifecycle === 'active' && typeof m.content === 'string' && m.content.trim());
  const groups = new Map();
  for (const m of active) {
    const entityId = Array.isArray(m.entityIds) && m.entityIds[0] ? m.entityIds[0] : (m.metadata?.entityIds?.[0]);
    const key = entityId ? 'entity:' + entityId : 'kind:' + (m.kind ?? 'note');
    const g = groups.get(key) ?? { key, entityId, members: [] };
    g.members.push(m);
    groups.set(key, g);
  }
  const minEvidence = options.minEvidence ?? 2;
  const models = [];
  for (const { key, entityId, members } of groups.values()) {
    const ids = [...new Set(members.map(m => m.id).filter(Boolean))].sort();
    if (ids.length < minEvidence) continue;
    const combined = members.slice(0, 30).map(m => m.content.trim()).join('\n');
    const summary = generateOverview(combined, options.summaryChars ?? 4000);
    const kind = members[0].kind ?? 'note';
    const topic = entityId ? (members[0].metadata?.entityName ?? entityId) : (KIND_TOPIC[kind] ?? kind);
    const revision = createHash('sha256').update(ids.join('|') + '|' + combined).digest('hex').slice(0, 16);
    models.push({
      id: 'mental:' + createHash('sha256').update(key).digest('hex').slice(0, 16),
      topic, key, kind, summary,
      evidence: ids, evidenceCount: ids.length,
      confidence: Math.min(0.9, 0.4 + ids.length * 0.08),
      importance: Math.max(...members.map(m => Number(m.importance ?? 0.5)), 0.5),
      language: detectMemoryLanguage(members[0].content),
      revision, living: true,
      updatedAt: Math.max(...members.map(m => Number(m.recordedAt ?? m.timestamp ?? 0))),
    });
    if (models.length >= (options.limit ?? 20) * 4) break;
  }
  return models.sort((a, b) => b.evidenceCount - a.evidenceCount || b.importance - a.importance).slice(0, options.limit ?? 20);
}
