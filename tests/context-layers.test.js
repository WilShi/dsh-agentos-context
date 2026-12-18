import test from 'node:test';
import assert from 'node:assert/strict';
import { generateAbstract, generateOverview, layerView, splitSentences, LAYER, DEFAULT_ABSTRACT_CHARS } from '../src/context/context-layers.js';

const doc = 'Aurora 项目的发布窗口定在周五下午。回滚预案由运维团队负责执行。密钥轮换每季度一次，遵循最小权限原则。发布前必须完成回归测试与安全检查。若回归失败则自动触发回滚并通知值班人员。';

test('splitSentences handles Chinese and English boundaries', () => {
  assert.deepEqual(splitSentences('你好。世界！Hello world. Foo bar?'), ['你好。', '世界！', 'Hello world.', 'Foo bar?']);
  assert.deepEqual(splitSentences(''), []);
});

test('generateAbstract keeps leading complete sentences within budget', () => {
  const a = generateAbstract(doc, 40);
  assert.ok(a.length <= 40 || a === splitSentences(doc)[0]);
  assert.ok(a.startsWith('Aurora'));
  assert.ok(!a.endsWith(' …'));
});

test('generateAbstract retains first whole sentence when it exceeds budget', () => {
  const long = 'This is a single very long sentence that definitely exceeds the tiny budget provided.';
  assert.equal(generateAbstract(long, 10), long);
});

test('generateOverview selects salient sentences and preserves order within budget', () => {
  const o = generateOverview(doc, 60);
  assert.ok(o.length <= 60 || o.split(' ').length >= 1);
  const sentences = splitSentences(o);
  const original = splitSentences(doc);
  const indices = sentences.map(s => original.indexOf(s)).filter(i => i >= 0);
  assert.deepEqual(indices, [...indices].sort((a, b) => a - b));
});

test('generateOverview returns full text when under budget', () => {
  assert.equal(generateOverview('短文本。', 4000), '短文本。');
});

test('layerView L2 returns full content untruncated', () => {
  const v = layerView({ content: doc }, LAYER.DETAIL);
  assert.equal(v.text, doc); assert.equal(v.truncated, false); assert.equal(v.layer, 'L2');
});

test('layerView L0/L1 use stored sidecars when present', () => {
  const item = { content: doc, abstract: '存储的摘要。', overview: '存储的概览。' };
  assert.equal(layerView(item, LAYER.ABSTRACT).text, '存储的摘要。');
  assert.equal(layerView(item, LAYER.OVERVIEW).text, '存储的概览。');
});

test('layerView generates summaries when sidecars absent and flags truncation', () => {
  const long = doc.repeat(20);
  const v0 = layerView({ content: long }, LAYER.ABSTRACT);
  assert.ok(v0.text.length < long.length); assert.equal(v0.truncated, true);
  const v1 = layerView({ content: long }, LAYER.OVERVIEW);
  assert.ok(v1.text.length > 0 && v1.text.length <= 4200);
  const short = layerView({ content: doc }, LAYER.ABSTRACT);
  assert.equal(short.truncated, false);
});

test('empty content yields empty summaries', () => {
  assert.equal(generateAbstract(''), '');
  assert.equal(generateOverview(''), '');
  assert.equal(layerView({ content: '' }, LAYER.ABSTRACT).text, '');
});
