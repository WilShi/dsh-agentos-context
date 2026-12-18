import test from 'node:test';
import assert from 'node:assert/strict';
import { crossEncoderScore, buildCorpusStats, rerank } from '../src/context/reranker.js';

test('crossEncoderScore ranks relevant passage above irrelevant', () => {
  const stats = buildCorpusStats(['Aurora 项目周五发布回滚由运维负责。', '今天天气晴朗适合散步。']);
  const relevant = crossEncoderScore('Aurora 发布 回滚', 'Aurora 项目周五发布回滚由运维负责。', stats);
  const irrelevant = crossEncoderScore('Aurora 发布 回滚', '今天天气晴朗适合散步。', stats);
  assert.ok(relevant > irrelevant);
  assert.ok(relevant > 0.3);
});

test('exact phrase interaction boosts score', () => {
  const stats = buildCorpusStats(['密钥轮换每季度一次。', '轮换密钥每季度一次。']);
  const exact = crossEncoderScore('密钥轮换', '密钥轮换每季度一次。', stats);
  const split = crossEncoderScore('密钥轮换', '轮换密钥每季度一次。', stats);
  assert.ok(exact >= split);
});

test('empty query or passage scores zero', () => {
  assert.equal(crossEncoderScore('', 'abc'), 0);
  assert.equal(crossEncoderScore('abc', ''), 0);
});

test('rerank sorts by blended score with deterministic fallback', async () => {
  const hits = [{ id: 'a', content: '今天天气晴朗。', score: 0.9 }, { id: 'b', content: 'Aurora 发布回滚由运维负责。', score: 0.5 }];
  const out = await rerank('Aurora 回滚', hits);
  assert.equal(out[0].id, 'b');
  assert.equal(out[0].metadata.rerank, 'cross-encoder');
  assert.ok(out[0].score >= out[1].score);
});

test('rerank uses neural provider when available and falls back on error', async () => {
  const hits = [{ id: 'a', content: 'x', score: 0.1 }, { id: 'b', content: 'y', score: 0.2 }];
  const neural = await rerank('q', hits, { neuralReranker: async () => [0.9, 0.1] });
  assert.equal(neural[0].id, 'a');
  assert.equal(neural[0].metadata.rerank, 'neural');
  const fallback = await rerank('q', hits, { neuralReranker: async () => { throw new Error('model down'); } });
  assert.equal(fallback[0].metadata.rerank, 'cross-encoder');
});

test('rerank respects topK and empty input', async () => {
  const hits = [{ id: 'a', content: 'Aurora', score: 0.5 }, { id: 'b', content: 'Aurora 发布', score: 0.6 }];
  assert.equal((await rerank('Aurora', hits, { topK: 1 })).length, 1);
  assert.deepEqual(await rerank('q', []), []);
});
