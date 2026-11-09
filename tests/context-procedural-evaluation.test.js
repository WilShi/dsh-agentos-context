import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateProceduralExperience, evaluateProceduralUsage, isProceduralQuery } from '../src/context/procedural-evaluation.js';

const chineseHit = {
  id: 'memory:p1',
  sourceId: 'source:p1',
  layer: 'procedural',
  content: '先检查数据库迁移，再重试服务。',
};

test('Chinese procedural answer distinguishes retrieval from actual citation use', () => {
  const base = {
    query: '部署失败后如何处理？',
    hits: [chineseHit],
    sources: { 'memory:p1': chineseHit },
    expectedSteps: ['检查数据库迁移', '重试服务'],
  };
  const retrievedOnly = evaluateProceduralExperience({ ...base, answer: '直接重启即可。', citations: [] });
  assert.equal(retrievedOnly.retrieved, true);
  assert.equal(retrievedOnly.used, false);
  assert.equal(retrievedOnly.stepCoverage, 0);
  assert.equal(retrievedOnly.citationSupportRate, 0);

  const used = evaluateProceduralExperience({
    ...base,
    answer: '先检查数据库迁移，再重试服务。',
    citations: [{ id: 'memory:p1', quote: '先检查数据库迁移' }],
  });
  assert.equal(used.retrieved, true);
  assert.equal(used.used, true);
  assert.equal(used.stepCoverage, 1);
  assert.equal(used.citationSupportRate, 1);
  assert.equal(used.usedCitationCount, 1);
});

test('a citation absent from the answer does not count as procedural use', () => {
  const result = evaluateProceduralExperience({
    query: '如何排查部署失败？',
    hits: [chineseHit],
    sources: new Map([['memory:p1', chineseHit]]),
    answer: '直接重启即可。',
    citations: [{ id: 'memory:p1', quote: '先检查数据库迁移' }],
    expectedSteps: ['检查数据库迁移'],
  });
  assert.equal(result.retrieved, true);
  assert.equal(result.used, false);
  assert.equal(result.usedCitationCount, 0);
  assert.equal(result.citationSupportRate, 1, 'the quote is source-supported even though the answer did not use it');
});

test('English markers support paraphrased answers and partial citation support', () => {
  const procedure = { id: 'memory:p', layer: 'procedural', content: 'Check database migrations before retrying.' };
  const semantic = { id: 'memory:s', layer: 'semantic', content: 'A different fact.' };
  const result = evaluateProceduralExperience({
    query: 'How do I troubleshoot a failed deployment?',
    hits: [semantic, procedure],
    sources: { 'memory:p': procedure, 'memory:s': semantic },
    answer: 'First inspect the database migration status [memory:p]. Then restart the service. Unrelated claim [memory:s].',
    citations: [
      { id: 'memory:p', quote: 'Check database migrations before retrying.' },
      { id: 'memory:s', quote: 'Ordinary fact' },
    ],
    expectedSteps: ['Check database migrations', 'Restart the service'],
  });
  assert.equal(result.retrieved, true);
  assert.equal(result.used, true);
  assert.equal(result.stepCoverage, 1);
  assert.equal(result.citationSupportRate, .5);
  assert.equal(result.proceduralHitCount, 1);
});

test('numeric citation labels and expected step objects are supported', () => {
  const procedure = { id: 'p', layer: 'procedural', content: 'Install the package. Run the tests.' };
  const result = evaluateProceduralUsage({
    query: 'How to install and verify the package?',
    hits: [procedure],
    sources: [procedure],
    answer: 'Install the package [1].',
    citations: [{ id: 'p', index: 1, quote: 'Install the package.' }],
    expectedSteps: [{ text: 'Install the package' }, { content: 'Run the tests' }],
  });
  assert.equal(result.used, true);
  assert.equal(result.coveredSteps, 1);
  assert.deepEqual(result.coveredStepIndices, [0]);
  assert.equal(result.stepCoverage, .5);
});

test('non-procedural queries are not applicable even with procedural hits', () => {
  assert.equal(isProceduralQuery('部署失败后如何处理？'), true);
  assert.equal(isProceduralQuery('How do I configure embeddings?'), true);
  assert.equal(isProceduralQuery('公司在哪里？'), false);
  const result = evaluateProceduralExperience({ query: '公司在哪里？', hits: [chineseHit], answer: '先检查数据库迁移', citations: [{ id: 'memory:p1', quote: '先检查数据库迁移' }] });
  assert.equal(result.procedural, false);
  assert.equal(result.retrieved, false);
  assert.equal(result.used, false);
  assert.equal(result.stepCoverage, 0);
});

test('empty expected steps and citations produce finite zero rates', () => {
  const result = evaluateProceduralExperience({ query: '如何配置？', hits: [chineseHit] });
  assert.equal(result.retrieved, true);
  assert.equal(result.used, false);
  assert.equal(result.stepCoverage, 0);
  assert.equal(result.citationSupportRate, 0);
  assert.equal(result.expectedStepCount, 0);
});
