import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalHarnessAdapter } from '../src/adapters/runtime.ts';
import { parseContextUri, contextLs, contextRead, contextGrep, contextTree } from '../src/context/context-fs.js';

test('parseContextUri parses scope/category/id', () => {
  assert.deepEqual(parseContextUri('context://local%3Adesktop/memories/m1'), { scopeId: 'local:desktop', category: 'memories', id: 'm1' });
  assert.deepEqual(parseContextUri('context://local%3Adesktop'), { scopeId: 'local:desktop', category: null, id: null });
  assert.equal(parseContextUri('http://x'), null);
});

test('context filesystem ls/read/grep/tree over real memories', async () => {
  const runtime = createLocalHarnessAdapter({ dbPath: ':memory:', knowledgeDbPath: ':memory:', defaultScopeId: 'local', harness: 'fs-test' });
  try {
    const svc = runtime.service;
    svc.store.saveMemory({ scopeId: 'local', content: 'Aurora 周五发布。', kind: 'fact' });
    svc.store.saveMemory({ scopeId: 'local', content: '回滚由运维负责。', kind: 'fact' });
    const root = await contextLs(svc, 'context://local');
    assert.deepEqual(root.entries.map(e => e.name), ['memories', 'knowledge', 'sources', 'mental-models']);
    const memDir = await contextLs(svc, 'context://local/memories');
    assert.equal(memDir.entries.length, 2);
    assert.ok(memDir.entries[0].summary.length > 0);
    const fileUri = memDir.entries[0].uri;
    const l2 = await contextRead(svc, fileUri, 'L2');
    assert.ok(l2.text.includes('Aurora') || l2.text.includes('回滚'));
    assert.equal(l2.truncated, false);
    const grep = await contextGrep(svc, 'Aurora', 'context://local/memories');
    assert.ok(grep.hits.length >= 1);
    const tree = await contextTree(svc, 'context://local', 1);
    assert.ok(tree.entries.find(e => e.name === 'memories').children.entries.length === 2);
  } finally { await runtime.close(); }
});

test('contextRead rejects invalid URI and missing item', async () => {
  const runtime = createLocalHarnessAdapter({ dbPath: ':memory:', knowledgeDbPath: ':memory:', defaultScopeId: 'local', harness: 'fs-err' });
  try {
    await assert.rejects(contextRead(runtime.service, 'context://local/memories', 'L1'), { code: 'INVALID_INPUT' });
    await assert.rejects(contextRead(runtime.service, 'context://local/memories/nonexistent', 'L2'), { code: 'NOT_FOUND' });
  } finally { await runtime.close(); }
});
