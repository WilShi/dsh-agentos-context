import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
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
  const leadingArticle = evaluateAnswerEvidence({ answer: 'The user prefers concise answers.', citations: [{ id: 'memory:2', quote: 'User prefers concise answers' }], sources: { 'memory:2': englishSource }, expectedAnswer: 'concise answers' })
  assert.equal(leadingArticle.unsupportedClaims, 0)
  const unsupportedEnglish = evaluateAnswerEvidence({ answer: 'The user prefers verbose answers.', citations: [{ id: 'memory:2', quote: 'User prefers concise answers' }], sources: { 'memory:2': englishSource }, expectedAnswer: 'concise answers' })
  assert.equal(unsupportedEnglish.unsupportedClaims, 1)
  const relativeDate = evaluateAnswerEvidence({ answer: 'Melanie went camping two weekends before July 17, 2023.', citations: [{ id: 'memory:2', quote: 'User prefers concise answers' }], sources: { 'memory:2': englishSource }, expectedAnswer: 'two weekends before 17 July 2023' })
  assert.equal(relativeDate.answerAccuracy, 1)
  const wrongDate = evaluateAnswerEvidence({ answer: 'Melanie went camping two weekends before July 18, 2023.', citations: [{ id: 'memory:2', quote: 'User prefers concise answers' }], sources: { 'memory:2': englishSource }, expectedAnswer: 'two weekends before 17 July 2023' })
  assert.equal(wrongDate.answerAccuracy, 0)
  for (const [answer, expected] of [['value is 5', '-5'], ['value is -5', '+5'], ['C', 'C++'], ['C++', 'C'], ['C#', 'C'], ['C++18', 'C++17'], ['C#10', 'C#9'], ['C+++', 'C++'], ['C++#', 'C++'], ['C++', 'C++ and Python'], ['Objective-C', 'C'], ['C++17.18', 'C++17'], ['C#9.10', 'C#9'], ['C++17junk', 'C++'], ['C#9junk', 'C#'], ['Objective-C', 'c']]) {
    const semanticSymbol = evaluateAnswerEvidence({ answer, citations: [{ id: 'memory:2', quote: 'User prefers concise answers' }], sources: { 'memory:2': englishSource }, expectedAnswer: expected })
    assert.equal(semanticSymbol.answerAccuracy, 0)
  }
  for (const [answer, expected] of [['C++', 'C++'], ['C++17', 'C++'], ['C#', 'C#'], ['C language', 'C']]) {
    const semanticSymbol = evaluateAnswerEvidence({ answer, citations: [], sources: {}, expectedAnswer: expected })
    assert.equal(semanticSymbol.answerAccuracy, 1, `${answer} should match ${expected}`)
  }
  const arithmeticSource = { id: 'memory:hours', content: 'The user works 40 hours each week and 10 additional hours during launch week.' }
  const arithmetic = evaluateAnswerEvidence({ answer: 'The user works 50 hours during launch week.', citations: [{ id: 'memory:hours', quote: arithmeticSource.content }], sources: { 'memory:hours': arithmeticSource }, expectedAnswer: '50' })
  assert.equal(arithmetic.answerAccuracy, 1)
  assert.equal(arithmetic.unsupportedClaims, 1)
  const arithmeticDiscourse = evaluateAnswerEvidence({ answer: 'The user works 50 hours during launch week, calculated as 40 regular hours plus 10 additional hours.', citations: [{ id: 'memory:hours', quote: arithmeticSource.content }], sources: { 'memory:hours': arithmeticSource }, expectedAnswer: '50' })
  assert.equal(arithmeticDiscourse.unsupportedClaims, 1)
  const arithmeticExtraClaim = evaluateAnswerEvidence({ answer: 'The user works 50 hours during launch week and prefers dark mode.', citations: [{ id: 'memory:hours', quote: arithmeticSource.content }], sources: { 'memory:hours': arithmeticSource }, expectedAnswer: '50' })
  assert.equal(arithmeticExtraClaim.unsupportedClaims, 1)
  const arithmeticWrong = evaluateAnswerEvidence({ answer: 'The user works 60 hours during launch week.', citations: [{ id: 'memory:hours', quote: arithmeticSource.content }], sources: { 'memory:hours': arithmeticSource }, expectedAnswer: '50' })
  assert.equal(arithmeticWrong.unsupportedClaims, 1)
  const arithmeticWrongUnit = evaluateAnswerEvidence({ answer: 'The user works 50 days during launch week.', citations: [{ id: 'memory:hours', quote: arithmeticSource.content }], sources: { 'memory:hours': arithmeticSource }, expectedAnswer: '50' })
  assert.equal(arithmeticWrongUnit.unsupportedClaims, 1)
  const adversarialSource = { id: 'memory:adversarial', content: 'The user works 40 regular hours and 10 additional hours. Dark mode is available. The user does not prefer dark mode. There are 2 plants. Launch lasts 5 days. C++17 and C#9 are mentioned.' }
  for (const answer of ['30 hours', '400 hours', '4 hours', '42 hours', '50 days', '57 hours', '49 hours', 'The user prefers dark mode', 'The user works 50 hours during launch week, calculated as 40 hours minus 10 hours']) {
    const result = evaluateAnswerEvidence({ answer, citations: [{ id: 'memory:adversarial', quote: adversarialSource.content }], sources: { 'memory:adversarial': adversarialSource }, expectedAnswer: '50' })
    assert.equal(result.unsupportedClaims, 1, answer)
  }
  for (const [sourceText, answer] of [['superuser works 50 hours', 'The user works 50 hours.'], ['abuser prefers dark mode', 'A user prefers dark mode.']]) {
    const source = { id: 'memory:boundary', content: sourceText }
    const result = evaluateAnswerEvidence({ answer, citations: [{ id: 'memory:boundary', quote: sourceText }], sources: { 'memory:boundary': source }, expectedAnswer: '50' })
    assert.equal(result.unsupportedClaims, 1, sourceText)
  }
  const hugeSource = 'a'.repeat(32000), hugeAnswer = 'a'.repeat(16000), hugeStarted = performance.now()
  const hugeResult = evaluateAnswerEvidence({ answer: hugeAnswer, citations: [{ id: 'memory:huge', quote: hugeSource }], sources: { 'memory:huge': { content: hugeSource } }, expectedAnswer: '50' })
  const hugeElapsed = performance.now() - hugeStarted
  assert.equal(hugeResult.unsupportedClaims, 1)
  assert.ok(hugeElapsed < 100, `bounded phrase matching took ${hugeElapsed}ms`)
  for (const [sourceText, answer] of [['a'.repeat(131072), 'a'.repeat(32768)], ['*'.repeat(64000), '*'.repeat(32768)], ['+'.repeat(64000), '+'.repeat(32768)]]) {
    const started = performance.now()
    let result
    assert.doesNotThrow(() => { result = evaluateAnswerEvidence({ answer, citations: [{ id: 'memory:max', quote: sourceText }], sources: { 'memory:max': { content: sourceText } }, expectedAnswer: '50' }) })
    assert.equal(result.unsupportedClaims, sourceText.startsWith('a') ? 1 : 0)
    assert.ok(performance.now() - started < 100)
  }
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
