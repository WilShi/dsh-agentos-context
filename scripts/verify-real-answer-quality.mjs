import { createAgentOSMemoryClient } from '../src/sdk.js'

const baseUrl = process.env.AGENTOS_CONTEXT_EVAL_URL
const token = process.env.AGENTOS_CONTEXT_EVAL_TOKEN
if (!baseUrl || !token) {
  console.log(JSON.stringify({ status: 'skipped', reason: 'Set AGENTOS_CONTEXT_EVAL_URL and AGENTOS_CONTEXT_EVAL_TOKEN to run real host model evaluation.' }, null, 2))
} else {
  const client = createAgentOSMemoryClient({ baseUrl, token })
  try {
    const scopeId = 'local:real-answer-quality'
    await client.saveMemory({ scopeId, content: 'User prefers concise answers', kind: 'preference', layer: 'semantic' })
    const result = await client.evaluateAnswer({ scopeId, query: 'What does the user prefer?', expectedAnswer: 'concise answers' })
    console.log(JSON.stringify({ status: 'completed', model: result.model, evaluation: result.evaluation, baseline: result.baseline?.evaluation, sameEvidence: result.sameEvidence, tokenBudget: result.tokenBudget, evidenceTokenBudget: result.evidenceTokenBudget, evidenceTokens: result.evidenceTokens, evidenceCount: result.evidenceCount }, null, 2))
    if (result.evaluation?.citationSupportRate < 1 || result.evaluation?.unsupportedClaims > 0) process.exitCode = 1
  } catch (error) {
    console.log(JSON.stringify({ status: 'unavailable', code: error?.code ?? 'MODEL_UNAVAILABLE', message: error?.message ?? 'Real model evaluation unavailable' }, null, 2))
  } finally {
    await client.close()
  }
}
