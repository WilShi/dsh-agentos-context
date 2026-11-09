import { createContextStore } from '../src/context/store.js'
import { createContextService } from '../src/context/service.js'
import { composeEvidenceAnswer } from '../src/context/answer-quality.js'
import { evaluateProceduralExperience } from '../src/context/procedural-evaluation.js'

const scopeId = 'local:procedural-quality'
const store = createContextStore({ dbPath: ':memory:' })
const service = createContextService({ store, legacy: { list: async () => [], get: async () => [], search: async () => [], dispose: async () => {} }, config: {}, defaultScope: () => scopeId })
const fixtures = [
  { content: '部署失败后先检查数据库迁移，再重试服务', query: '部署失败后如何处理？', steps: ['检查数据库迁移', '重试服务'] },
  { content: 'After a failed deployment, check the database migration and then retry the service', query: 'How do I recover from a failed deployment?', steps: ['check the database migration', 'retry the service'] },
]
for (const fixture of fixtures) service.saveMemory({ scopeId, content: fixture.content, kind: 'plan', layer: 'procedural' })
const results = []
for (const fixture of fixtures) {
  const hits = await service.search({ scopeId, query: fixture.query, limit: 3 })
  const answer = composeEvidenceAnswer(hits)
  const sources = new Map(hits.map(row => [row.id, row]))
  results.push(evaluateProceduralExperience({ query: fixture.query, hits, answer: answer.text, citations: answer.citations, sources, expectedSteps: fixture.steps }))
}
const report = {
  count: results.length,
  retrieved: results.filter(row => row.retrieved).length,
  used: results.filter(row => row.used).length,
  stepCoverage: results.reduce((sum, row) => sum + row.stepCoverage, 0) / results.length,
  citationSupportRate: results.reduce((sum, row) => sum + row.citationSupportRate, 0) / results.length,
  results,
}
console.log(JSON.stringify(report, null, 2))
await service.close()
if (report.used !== report.count || report.stepCoverage < 0.8 || report.citationSupportRate < 1) process.exitCode = 1
