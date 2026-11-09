import test from 'node:test'
import assert from 'node:assert/strict'
import {registerCapture} from '../src/capture.js'

function message(text) {
  return {id:'q',role:'user',source:{kind:'user'},content:[{type:'text',text}]}
}
function contextFor(captured, distilled) {
  return {
    on(_name, handler) { this.handler = handler; return () => {} },
    logger: { warn() {} },
  }
}
async function runCapture(text, {distiller = null, distilled = false} = {}) {
  const calls = []
  const backend = {
    captureSource: async input => { calls.push(input); return {id:'memory:1'} },
    captureOntologyCandidates: async () => ({}),
  }
  const ctx = contextFor(calls, distilled)
  registerCapture(ctx, backend, {
    scopeId:'local:test', capturePrompts:true, distillOnCapture:distilled,
    flushOnCapture:true, requestTimeoutMs:1000, ontologyEnabled:false,
  }, {distiller})
  const question = message(text)
  await ctx.handler({agent:{session:{id:'s',header:{cwd:'C:/project'}}},messages:[question]}, async () => ({kind:'enter',messages:[question]}))
  return calls
}

test('Chinese fallback capture stores language, schema and source evidence', async () => {
  const calls = await runCapture('用户偏好简洁直接的回答。')
  assert.equal(calls.length, 1)
  const input = calls[0]
  assert.equal(input.metadata.language, 'zh')
  assert.equal(input.metadata.schemaVersion, 'agentos-memory/v2')
  assert.equal(input.metadata.derived, false)
  assert.ok(input.metadata.evidence.quote.includes('简洁'))
})

test('English fallback capture stores English language and source evidence', async () => {
  const calls = await runCapture('User prefers concise answers.')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].metadata.language, 'en')
  assert.equal(calls[0].metadata.schemaVersion, 'agentos-memory/v2')
  assert.equal(calls[0].metadata.derived, false)
})

test('Chinese and English distilled capture preserve derived, confidence and validity', async () => {
  const distiller = { distillEnvelope: async text => ({
    memories: [{content:text.includes('简洁') ? '用户偏好简洁回答' : 'User prefers concise answers', kind:'preference', layer:'semantic', confidence:.8, evidence:{quote:text.includes('简洁') ? '简洁回答' : 'concise answers'}}],
    entities: [], relations: [],
  }) }
  const chinese = await runCapture('用户偏好简洁回答', {distiller, distilled:true})
  assert.equal(chinese[0].metadata.language, 'zh')
  assert.equal(chinese[0].metadata.derived, true)
  assert.equal(chinese[0].metadata.confidence, .8)
  const english = await runCapture('User prefers concise answers', {distiller, distilled:true})
  assert.equal(english[0].metadata.language, 'en')
  assert.equal(english[0].metadata.derived, true)
})
