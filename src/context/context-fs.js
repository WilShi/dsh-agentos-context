/**
 * Context filesystem (OpenViking-inspired viking:// paradigm).
 * Projects memories/knowledge/sources/mental-models into a browsable virtual
 * filesystem under context://<scope>/<category>[/<id>]. Agents navigate with
 * ls/tree/read/grep; every directory carries an L0 summary so relevance can be
 * judged before loading full content.
 */
import { generateAbstract } from './context-layers.js';

const CATEGORIES = ['memories', 'knowledge', 'sources', 'mental-models'];
const enc = encodeURIComponent;

export function parseContextUri(uri) {
  const match = String(uri ?? '').match(/^context:\/\/([^/]+)(?:\/([^/]+))?(?:\/(.+))?$/u);
  if (!match) return null;
  return { scopeId: decodeURIComponent(match[1]), category: match[2] ? decodeURIComponent(match[2]) : null, id: match[3] ? decodeURIComponent(match[3]) : null };
}

function entry(name, uri, type, summary) { return { name, uri, type, ...(summary ? { summary } : {}) }; }

export async function contextLs(service, uri, opts = {}) {
  const parsed = parseContextUri(uri);
  if (!parsed) throw Object.assign(new Error('invalid context URI'), { code: 'INVALID_INPUT' });
  const { scopeId, category, id } = parsed;
  const base = 'context://' + enc(scopeId);
  if (!category) return { uri, entries: CATEGORIES.map(c => entry(c, base + '/' + c, 'dir')) };
  if (!CATEGORIES.includes(category)) throw Object.assign(new Error('unknown category'), { code: 'NOT_FOUND' });
  if (id) return { uri, entries: [entry('L0', uri + '?layer=L0', 'file'), entry('L1', uri + '?layer=L1', 'file'), entry('L2', uri + '?layer=L2', 'file')] };
  if (category === 'memories') {
    const items = await service.listMemories({ scopeId, lifecycle: 'active', limit: 200 }, opts);
    return { uri, entries: (items ?? []).map(m => entry(m.id, base + '/memories/' + enc(m.id), 'file', generateAbstract(m.content))) };
  }
  if (category === 'knowledge') {
    try {
      const docs = await service.listDocuments({ scopeId, limit: 200 }, opts);
      return { uri, entries: (docs ?? []).map(d => entry(d.filename, base + '/knowledge/' + enc(d.id), 'file', String(d.metadata?.abstract ?? '') || generateAbstract(d.filename))) };
    } catch (error) { if (error?.code === 'STORE_UNAVAILABLE') return { uri, entries: [] }; throw error; }
  }
  if (category === 'mental-models') {
    const { items } = await service.mentalModels({ scopeId, limit: 50 }, opts);
    return { uri, entries: (items ?? []).map(m => entry(m.topic, base + '/mental-models/' + enc(m.id), 'file', generateAbstract(m.summary))) };
  }
  if (category === 'sources') {
    try {
      const items = (await service.listSources?.({ scopeId }, opts)) ?? [];
      return { uri, entries: (items ?? []).map(s => entry(s.id, base + '/sources/' + enc(s.id), 'file', String(s.location ?? s.id))) };
    } catch (error) { if (error?.code === 'STORE_UNAVAILABLE') return { uri, entries: [] }; throw error; }
  }
  return { uri, entries: [] };
}

export async function contextRead(service, uri, layer = 'L1', opts = {}) {
  const parsed = parseContextUri(uri);
  if (!parsed || !parsed.category || !parsed.id) throw Object.assign(new Error('read requires a file URI'), { code: 'INVALID_INPUT' });
  const { scopeId, category, id } = parsed;
  if (category === 'memories') {
    const item = await service.getMemory({ scopeId, id }, opts);
    if (!item) throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
    const content = String(item.content ?? '');
    const text = layer === 'L0' ? generateAbstract(content) : layer === 'L2' ? content : (String(item.metadata?.summary ?? '') || content);
    return { uri, layer, text, truncated: text.length < content.length };
  }
  if (category === 'knowledge') {
    const view = await service.documentLayers({ scopeId, id, layer }, opts);
    return { uri, layer: view.layer, text: view.text, truncated: view.truncated };
  }
  if (category === 'mental-models') {
    const { item } = await service.mentalModels({ scopeId, id }, opts);
    return { uri, layer: 'L1', text: item.summary, truncated: false };
  }
  throw Object.assign(new Error('unreadable category'), { code: 'NOT_FOUND' });
}

export async function contextGrep(service, query, uri, opts = {}) {
  const parsed = parseContextUri(uri);
  if (!parsed) throw Object.assign(new Error('invalid context URI'), { code: 'INVALID_INPUT' });
  const { scopeId, category } = parsed;
  if (!query || typeof query !== 'string') throw Object.assign(new Error('query required'), { code: 'INVALID_INPUT' });
  if (category === 'knowledge') { const { items } = await service.searchDocuments({ scopeId, query, limit: 20 }, opts); return { uri, hits: (items ?? []).map(h => ({ uri: 'context://' + enc(scopeId) + '/knowledge/' + enc(h.documentId), name: h.documentName, content: h.content, score: h.score })) }; }
  const items = await service.search({ scopeId, query, limit: 20 }, opts);
  return { uri, hits: (items ?? []).map(m => ({ uri: 'context://' + enc(scopeId) + '/memories/' + enc(m.id), name: m.id, content: m.content, score: m.score ?? 0 })) };
}

export async function contextTree(service, uri, depth = 2, opts = {}) {
  const node = await contextLs(service, uri, opts);
  if (depth <= 0) return { uri, entries: node.entries };
  const entries = [];
  for (const e of node.entries.slice(0, 30)) {
    if (e.type === 'dir') entries.push({ ...e, children: await contextTree(service, e.uri, depth - 1, opts) });
    else entries.push(e);
  }
  return { uri, entries };
}
