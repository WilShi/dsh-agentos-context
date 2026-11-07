import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDataset, splitEvidence, sessionNumberOfDiaId } from '../scripts/lib/locomo-dataset.mjs';
import { lexicalLegacyScore, rankLegacy, legacyRankScore } from '../scripts/lib/legacy-lexical.mjs';
import { createBm25Index, tokenize } from '../scripts/lib/bm25.mjs';
import { estimateTokens, hitAtK, percentile, reciprocalRank, summarize } from '../scripts/lib/metrics.mjs';
import { runBenchmark } from '../scripts/verify-retrieval-benchmark.mjs';

// Tiny inline fixture that mirrors the official locomo10.json shape; the real
// benchmark reads ../../research/benchmarks/data/locomo10.json instead.
const fixture = [
  {
    sample_id: 'conv-test',
    conversation: {
      speaker_a: 'Alice',
      speaker_b: 'Bob',
      session_1_date_time: '1:56 pm on 8 May, 2023',
      session_1: [
        { dia_id: 'D1:1', speaker: 'Alice', text: 'I adopted a greyhound named Comet last spring.' },
        { dia_id: 'D1:2', speaker: 'Bob', text: 'That is lovely. I run a bakery downtown.' },
      ],
      session_2_date_time: '9:10 am on 2 June, 2023',
      session_2: [
        { dia_id: 'D2:1', speaker: 'Alice', text: 'Comet chewed my running shoes again.' },
        { dia_id: 'D2:2', speaker: 'Bob', text: 'Bakery orders doubled after the festival.' },
      ],
    },
    qa: [
      { question: 'What is the name of the greyhound?', answer: 'Comet', evidence: ['D1:1'], category: 4 },
      { question: 'What did the dog chew?', answer: 'running shoes', evidence: ['D2:1'], category: 1 },
      { question: 'When did the bakery orders double?', answer: 'after the festival', evidence: ['D2:2'], category: 2 },
      { question: 'What do they disagree about?', evidence: ['D9:9'], category: 5 },
      { question: 'No evidence question?', answer: 'x', evidence: [], category: 3 },
    ],
  },
];

test('evidence parsing tolerates malformed locomo strings and dedupes', () => {
  assert.deepEqual(splitEvidence(['D1:3']), ['D1:3']);
  assert.deepEqual(splitEvidence(['D8:6; D9:17']), ['D8:6', 'D9:17']);
  assert.deepEqual(splitEvidence(['D9:1 D4:4 D4:6']), ['D9:1', 'D4:4', 'D4:6']);
  assert.deepEqual(splitEvidence(['D']), []);
  assert.deepEqual(splitEvidence(['D:11:26']), [], 'malformed D:11:26 must not be treated as a session');
  assert.deepEqual(splitEvidence(['D1:1', 'D1:1']), ['D1:1']);
  assert.equal(sessionNumberOfDiaId('D17:4'), 17);
  assert.equal(sessionNumberOfDiaId('nope'), null);
});

test('dataset builder creates one memory per session and maps evidence to sessions', () => {
  const built = buildDataset(fixture);
  assert.equal(built.stats.sampleCount, 1);
  assert.equal(built.stats.sessionCount, 2);
  const sample = built.samples[0];
  assert.equal(sample.sessions[0].sessionId, 'conv-test#session-1');
  assert.match(sample.sessions[0].content, /Session 1 \(1:56 pm on 8 May, 2023\)/u);
  assert.match(sample.sessions[0].content, /\[D1:1\] Alice: I adopted a greyhound/u);
  // adversarial (cat 5) and evidence-less questions are dropped by default
  assert.equal(sample.questions.length, 3);
  assert.deepEqual(sample.questions.map((question) => question.goldSessions), [[1], [2], [2]]);
  assert.deepEqual(sample.questions.map((question) => question.categoryName), ['single-hop', 'multi-hop', 'temporal']);
});

test('legacy scoring mirrors service.js: exact substring is 0.8, weak overlap below threshold', () => {
  assert.equal(lexicalLegacyScore('greyhound named Comet', 'I adopted a greyhound named Comet last spring.'), 0.8);
  assert.equal(lexicalLegacyScore('zzz qqq', 'I adopted a greyhound named Comet last spring.'), 0);
  const strong = lexicalLegacyScore('what is the greyhound name', 'I adopted a greyhound named Comet last spring.');
  assert.ok(strong > 0.3 && strong <= 0.79, 'partial overlap scores in (0.3, 0.79]');
  // rank boost is a monotonic constant for semantic/0.5 memories
  assert.equal(legacyRankScore(0.5, { recordedAt: null }), legacyRankScore(0.5, { recordedAt: null }));
  assert.ok(legacyRankScore(0.6) > legacyRankScore(0.5));
});

test('legacy ranker returns the session containing the evidence turn first', () => {
  const memories = [
    { id: 'conv-test#session-1', content: 'Session 1\n[D1:1] Alice: I adopted a greyhound named Comet last spring.' },
    { id: 'conv-test#session-2', content: 'Session 2\n[D2:1] Alice: Comet chewed my running shoes again.' },
  ];
  const ranked = rankLegacy('What is the name of the greyhound?', memories, 5);
  assert.equal(ranked[0].id, 'conv-test#session-1');
  assert.ok(ranked.every((row) => row.score >= 0.3));
});

test('bm25 reference ranks the planted session first and separates vocabulary', () => {
  const index = createBm25Index([
    { id: 's1', content: 'Session 1 greyhound adoption Comet running shoes chewed' },
    { id: 's2', content: 'Session 2 bakery orders doubled after the festival downtown' },
    { id: 's3', content: 'Session 3 unrelated talking about the weather and trains' },
  ]);
  const ranked = index.search('what did the greyhound chew', 3);
  assert.equal(ranked[0].id, 's1');
  assert.ok(ranked.length >= 1);
  assert.deepEqual(tokenize('The Greyhounds'), ['greyhounds', 'greyhound']);
  assert.deepEqual(tokenize('memories'), ['memories', 'memory']);
});

test('metrics: recall, MRR, percentiles and token estimate', () => {
  assert.equal(hitAtK([2, 5, 9], [9], 2), 0);
  assert.equal(hitAtK([2, 5, 9], [9], 3), 1);
  assert.equal(reciprocalRank([2, 5, 9], [9], 10), 1 / 3);
  assert.equal(reciprocalRank([2, 5, 9], [7], 10), 0);
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(percentile([10, 20, 30, 40], 95), 40);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('中文'), 2);
  const summary = summarize([
    { hit: { 1: 1, 3: 1, 5: 1, 10: 1 }, mrr: 1, latencyMs: 1, injectedTokens: 10, empty: false, multiSession: false },
    { hit: { 1: 0, 3: 0, 5: 1, 10: 1 }, mrr: 0.2, latencyMs: 3, injectedTokens: 30, empty: false, multiSession: true },
  ]);
  assert.equal(summary.questions, 2);
  assert.equal(summary.recall.at1, 0.5);
  assert.equal(summary.recall.at5, 1);
  assert.equal(summary.missedAt10, 0);
  assert.equal(summary.multiSession.questions, 1);
  // percentile() uses the nearest-rank lower bound: p50 of [1,3] is 1.
  assert.equal(summary.latencyMs.p50, 1);
  assert.equal(summary.injectedTokens.p95, 30);
});

test('runBenchmark returns retrieval metrics for legacy and bm25 on the inline fixture', async () => {
  const result = await runBenchmark(fixture, { modes: ['legacy', 'bm25-reference'], k: 10, injectK: 5 });
  assert.equal(result.config.memoryCount, 2);
  assert.equal(result.config.questionCount, 3);
  const legacy = result.modes.legacy;
  assert.equal(legacy.available, true);
  assert.ok(legacy.overall.recall.at1 >= 0.5, 'legacy finds the planted session for most questions');
  assert.ok(legacy.overall.injectedTokens.mean > 0);
  const bm25 = result.modes['bm25-reference'];
  assert.equal(bm25.available, true);
  assert.ok(bm25.overall.recall.at1 >= 0.5);
  // The production retrieval module is discovered dynamically and ranked.
  const improvedRun = await runBenchmark(fixture, { modes: ['improved'] });
  assert.equal(improvedRun.modes.improved.available, true);
  assert.ok(improvedRun.modes.improved.overall.recall.at1 >= 0.5);
});

test('gold evidence spanning two sessions still counts as a hit when either is recalled', async () => {
  const multi = [
    {
      sample_id: 'conv-multi',
      conversation: {
        session_1: [{ dia_id: 'D1:1', speaker: 'A', text: 'The project codename is Falcon.' }],
        session_1_date_time: '1 May 2023',
        session_2: [{ dia_id: 'D2:1', speaker: 'A', text: 'Falcon shipped to customers in June.' }],
        session_2_date_time: '2 June 2023',
      },
      qa: [{ question: 'When did Falcon ship?', answer: 'June', evidence: ['D1:1', 'D2:1'], category: 1 }],
    },
  ];
  const result = await runBenchmark(multi, { modes: ['bm25-reference'] });
  assert.equal(result.config.questionCount, 1);
  assert.equal(result.modes['bm25-reference'].available, true);
  const record = result.modes['bm25-reference'];
  assert.equal(record.overall.recall.at1, 1);
});
