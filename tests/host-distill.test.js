import test from 'node:test'
import assert from 'node:assert/strict'
import {createHostDistiller} from '../src/host-distill.ts'

const base = {
  embeddingBaseUrl:'', apiKeyEnv:'TEST_KEY', distillModel:'', distillBaseUrl:'',
  distillTimeoutMs:1000, distillMaxTokens:800, allowRemoteModels:false,
}
function hostWithText(text, finish = {kind:'stop'}) {
  return {
    listProviders: () => [{id:'host', name:'Host'}],
    listModels: async () => [{id:'chat-model'}],
    async *stream() {
      yield {type:'text-delta', index:0, text}
      yield {type:'finish', reason:finish}
    },
  }
}
const envelope = JSON.stringify({memories:[{content:'用户偏好简洁回答',kind:'preference',layer:'semantic'}],entities:[],relations:[]})

test('host distiller assembles Chinese and English streaming output', async () => {
  const chinese = createHostDistiller({llm:hostWithText(envelope)}, base)
  const result = await chinese.distillEnvelope('用户偏好简洁回答')
  assert.equal(result.memories[0].content, '用户偏好简洁回答')
  const englishEnvelope = JSON.stringify({memories:[{content:'User prefers concise answers',kind:'preference'}],entities:[],relations:[]})
  const english = createHostDistiller({llm:hostWithText(englishEnvelope)}, base)
  const parsed = await english.distillEnvelope('User prefers concise answers')
  assert.equal(parsed.memories[0].content, 'User prefers concise answers')
})

test('host distiller checks terminal errors and max token truncation', async () => {
  const failed = createHostDistiller({llm:hostWithText('', {kind:'error', failure:{code:'AUTH', message:'bad key'}})}, base)
  await assert.rejects(failed.distillEnvelope('test'), {code:'AUTH'})
  const truncated = createHostDistiller({llm:hostWithText('{}', {kind:'max-tokens'})}, base)
  await assert.rejects(truncated.distillEnvelope('test'), {code:'DISTILL_MAX_TOKENS'})
})

test('host distiller reports missing provider without calling a remote API', async () => {
  const distiller = createHostDistiller({}, base)
  await assert.rejects(distiller.distillEnvelope('test'), {code:'DISTILL_UNAVAILABLE'})
})
