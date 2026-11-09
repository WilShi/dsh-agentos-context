import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeEvidence } from '../src/context/evidence-merger.js'
import { composeEvidenceAnswer, evaluateAnswerEvidence, summarizeAnswerQuality } from '../src/context/answer-quality.js'
import { packEvidence } from '../src/context/evidence-budget.js'

test('evidence merge preserves channels and marks procedural/multi-hop plans', () => {
  const hits = [
    { id: 'semantic-1', content: '普通事实', layer: 'semantic', score: .5 },
    { id: 'procedure-1', content: '先检查数据库迁移，再重试服务', layer: 'procedural', score: .4 },
  ]
  const merged = mergeEvidence([{ mode: 'bm25', weight: 1, hits }], {
    limit: 2,
    plan: { type: 'procedural', multiHop: true, entityHints: ['PostgreSQL'], timeRange: null },
  })
  assert.equal(merged.length, 2)
  assert.equal(merged[0].metadata.queryKind, 'procedural')
  assert.equal(merged[0].metadata.multiHop, true)
  assert.deepEqual(merged[0].metadata.entityHints, ['PostgreSQL'])
  assert.equal(merged.some(row => row.metadata.searchModes?.includes('preferred-layer')), true)
})

test('extractive answers have exact citations and flag unsupported claims', () => {
  const source = { id: 'memory:1', content: '用户偏好简洁回答', sourceId: 'source:1' }
  const answer = composeEvidenceAnswer([source])
  assert.equal(answer.text, '用户偏好简洁回答')
  const supported = evaluateAnswerEvidence({
    answer: answer.text,
    citations: answer.citations,
    sources: { 'memory:1': source },
    expectedAnswer: '简洁回答',
    tokenBudget: 100,
  })
  assert.equal(supported.answerAccuracy, 1)
  assert.equal(supported.citationSupportRate, 1)
  assert.equal(supported.unsupportedClaims, 0)
  const hallucinated = evaluateAnswerEvidence({
    answer: '用户偏好简洁回答。用户还喜欢红色。',
    citations: answer.citations,
    sources: { 'memory:1': source },
    expectedAnswer: '简洁回答',
  })
  assert.equal(hallucinated.unsupportedClaims, 1)
  const englishSource = { id: 'memory:2', content: 'User prefers concise answers', sourceId: 'source:2' }
  const composite = evaluateAnswerEvidence({
    answer: '用户偏好简洁回答（User prefers concise answers）',
    citations: [{ id: 'memory:1', quote: '用户偏好简洁回答' }, { id: 'memory:2', quote: 'User prefers concise answers' }],
    sources: { 'memory:1': source, 'memory:2': englishSource },
  })
  assert.equal(composite.unsupportedClaims, 0)
  const summary = summarizeAnswerQuality([supported, hallucinated])
  assert.equal(summary.citationSupportRate, 1)
  assert.equal(summary.unsupportedClaims, 1)
})

test('evidence packing enforces hard token budgets and preserves source prefixes', () => {
  const packed = packEvidence([{ id: 'a', content: 'abcdef'.repeat(1000) }, { id: 'b', content: 'second evidence' }], { tokenBudget: 64 })
  assert.equal(packed.tokens <= 64, true)
  assert.equal(packed.truncated, true)
  assert.equal(packed.items[0].content.startsWith('abcdef'), true)
  const relevant = packEvidence([{ id: 'session', content: 'Session 1 (1 January 2023)\n[D1:1] unrelated text\n[D1:2] User prefers PostgreSQL for storage\n[D1:3] more unrelated text' }], { query: 'PostgreSQL storage', tokenBudget: 128 })
  assert.equal(relevant.items[0].content.includes('PostgreSQL'), true)
  assert.equal(relevant.items[0].content.includes('Session 1'), true)
  const unbounded = packEvidence([{ id: 'long', content: 'x'.repeat(10000) }], { tokenBudget: 0 })
  assert.equal(unbounded.truncated, false)
  assert.equal(unbounded.items[0].content.length, 10000)
})

test('answer quality reports token budget violations', () => {
  const result = evaluateAnswerEvidence({ answer: 'one two three four five', citations: [], sources: {}, tokenBudget: 1 })
  assert.equal(result.budgetExceeded, true)
})
