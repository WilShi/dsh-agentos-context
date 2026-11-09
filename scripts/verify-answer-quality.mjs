import { createContextStore } from '../src/context/store.js'
import { createContextService } from '../src/context/service.js'
import { composeEvidenceAnswer, evaluateAnswerEvidence, summarizeAnswerQuality } from '../src/context/answer-quality.js'
import { lexicalLegacyScore } from './lib/legacy-lexical.mjs'

const scopeId = 'local:answer-quality'
const store = createContextStore({ dbPath: ':memory:' })
const legacy = { list: async () => [], get: async () => [], search: async () => [], dispose: async () => {} }
const service = createContextService({ store, legacy, config: {}, defaultScope: () => scopeId })

const fixtures = [
  { content: '用户偏好简洁回答', kind: 'preference', layer: 'semantic', query: '用户偏好什么回答？', expected: '用户偏好简洁回答' },
  { content: 'User prefers concise answers', kind: 'preference', layer: 'semantic', query: 'What does the user prefer?', expected: 'User prefers concise answers' },
  { content: '部署失败后先检查数据库迁移，再重试服务', kind: 'plan', layer: 'procedural', query: '部署失败后应该怎么处理？', expected: '先检查数据库迁移，再重试服务' },
]
for (const fixture of fixtures) service.saveMemory({ scopeId, content: fixture.content, kind: fixture.kind, layer: fixture.layer })
const rows = store.listMemories({ scopeId, lifecycle: 'active', limit: 100 })
const results = { improved: [], baseline: [] }
for (const fixture of fixtures) {
  const improvedHits = await service.search({ scopeId, query: fixture.query, limit: 3 })
  const improvedAnswer = composeEvidenceAnswer(improvedHits)
  const improvedSources = new Map(improvedHits.map(row => [row.id, row]))
  results.improved.push(evaluateAnswerEvidence({
    answer: improvedAnswer.text,
    citations: improvedAnswer.citations,
    sources: improvedSources,
    expectedAnswer: fixture.expected,
    tokenBudget: 320,
  }))
  const baselineHits = rows
    .map(row => ({ ...row, score: lexicalLegacyScore(fixture.query, row.content) }))
    .filter(row => row.score >= 0.3)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
  const baselineAnswer = composeEvidenceAnswer(baselineHits)
  const baselineSources = new Map(baselineHits.map(row => [row.id, row]))
  results.baseline.push(evaluateAnswerEvidence({
    answer: baselineAnswer.text,
    citations: baselineAnswer.citations,
    sources: baselineSources,
    expectedAnswer: fixture.expected,
    tokenBudget: 320,
  }))
}
const report = {
  budgetTokens: 320,
  comparator: 'lexical-baseline (not Mem0/Zep)',
  improved: summarizeAnswerQuality(results.improved),
  baseline: summarizeAnswerQuality(results.baseline),
}
console.log(JSON.stringify(report, null, 2))
await service.close()
if (report.improved.budgetExceeded || report.improved.citationSupportRate < 1 || report.improved.answerAccuracy < 1) process.exitCode = 1
