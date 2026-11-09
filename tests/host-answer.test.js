import test from 'node:test'
import assert from 'node:assert/strict'
import {createHostAnswerer} from '../src/host-answer.ts'
import {evaluateModelAnswer, parseModelAnswer} from '../src/context/answer-quality.js'
import {createContextStore} from '../src/context/store.js'
import {createContextService} from '../src/context/service.js'
import {createContextRpcHandler} from '../src/context/rpc-service.js'

const base = { answerMaxTokens: 800, answerTimeoutMs: 1000 }
function hostWithText(text, finish = {kind:'stop'}) {
  return { listProviders: () => [{id:'host', name:'Host'}], listModels: async () => [{id:'chat-model'}], async *stream() { yield {type:'text-delta', index:0, text}; yield {type:'finish', reason:finish} } }
}

test('host answerer streams bilingual JSON with exact citations', async () => {
  const english = JSON.stringify({answer:'User prefers concise answers',citations:[{id:'memory:1',quote:'User prefers concise answers'}]})
  const answerer = createHostAnswerer({llm:hostWithText(english)}, base)
  const result = await answerer.answer({query:'What does the user prefer?',evidence:[{id:'memory:1',content:'User prefers concise answers'}]})
  assert.equal(result.text, 'User prefers concise answers')
  assert.equal(result.model, 'chat-model')
  const evaluated = evaluateModelAnswer({output:english,sources:{'memory:1':'User prefers concise answers'},expectedAnswer:'concise answers'})
  assert.equal(evaluated.evaluation.citationSupportRate, 1)
  const chinese = JSON.stringify({answer:'用户偏好简洁回答',citations:[{id:'memory:2',quote:'用户偏好简洁回答'}]})
  const fence = String.fromCharCode(96).repeat(3)
  const parsed = parseModelAnswer([fence + 'json', chinese, fence].join(String.fromCharCode(10)))
  assert.equal(parsed.text, '用户偏好简洁回答')
})

test('host answerer rejects malformed output and truncation', async () => {
  const malformed = createHostAnswerer({llm:hostWithText('not json')}, base)
  await assert.rejects(malformed.answer({query:'test',evidence:[]}), {code:'ANSWER_FORMAT_INVALID'})
  const truncated = createHostAnswerer({llm:hostWithText('{}', {kind:'max-tokens'})}, base)
  await assert.rejects(truncated.answer({query:'test',evidence:[]}), {code:'DISTILL_MAX_TOKENS'})
})

test('answer prompts allow bounded inference only for open-inferential queries', async () => {
  const payload = JSON.stringify({answer:'unknown',citations:[]})
  const seen = []
  const llm = { listProviders: () => [{id:'host',name:'Host'}], listModels: async () => [{id:'chat-model'}], async *stream(options) { seen.push(options); yield {type:'text-delta',index:0,text:payload}; yield {type:'finish',reason:{kind:'stop'}} } }
  const answerer = createHostAnswerer({llm}, base)
  await answerer.answer({query:'Would Caroline be considered religious?',evidence:[]})
  await answerer.answer({query:'agentOS context 与 PostgreSQL 有什么关系？',evidence:[]})
  assert.match(seen[0].system, /bounded reasonable inference/)
  assert.match(seen[1].system, /Cover every requested part/)
})

test('host judge returns semantic correctness and unsupported additions', async () => {
  const payload = JSON.stringify({correct:true,supported:false,citationSupported:false,unsupportedClaims:['extra claim'],explanation:'one addition lacks evidence'})
  const answerer = createHostAnswerer({llm:hostWithText(payload)}, base)
  const result = await answerer.judge({question:'When?',expectedAnswer:'October 19, 2022',answer:'19 October 2022',evidence:[],citations:[]})
  assert.equal(result.correct, true)
  assert.equal(result.supported, false)
  assert.deepEqual(result.unsupportedClaims, ['extra claim'])
})

test('answer/judge RPC uses the independent host judge', async () => {
  const store = createContextStore({dbPath:':memory:'})
  const service = createContextService({store, legacy:{list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}, config:{}, defaultScope:()=> 'local:test'})
  const answerer = {judge:async()=>({correct:true,supported:true,citationSupported:true,unsupportedClaims:[],explanation:'supported',model:'mock-model'})}
  const handler = createContextRpcHandler({service,credentials:{},config:{},distiller:{},sessions:undefined,answerer})
  const result = await handler('answer/judge',{scopeId:'local:test',question:'When?',expectedAnswer:'October 19, 2022',answer:'19 October 2022',citations:[],evidence:[]},new AbortController().signal)
  assert.equal(result.correct, true)
  assert.equal(result.model, 'mock-model')
  await service.close()
})

test('answer/evaluate RPC evaluates model citations against retrieved sources', async () => {
  const store = createContextStore({dbPath:':memory:'})
  const service = createContextService({store, legacy:{list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}, config:{}, defaultScope:()=> 'local:test'})
  const saved = service.saveMemory({scopeId:'local:test',content:'User prefers concise answers',kind:'preference'})
  const answerer = {answer:async()=>({text:'User prefers concise answers',citations:[{id:saved.id,quote:saved.content}],model:'mock-model'})}
  const handler = createContextRpcHandler({service,credentials:{},config:{},distiller:{},sessions:undefined,answerer})
  const result = await handler('answer/evaluate',{scopeId:'local:test',query:'What does the user prefer?',expectedAnswer:'concise answers'},new AbortController().signal)
  assert.equal(result.evaluation.answerAccuracy, 1)
  assert.equal(result.evaluation.citationSupportRate, 1)
  assert.equal(result.evidenceCount, 1)
  assert.equal(result.baseline.evaluation.answerAccuracy, 1)
  assert.equal(result.baseline.evaluation.citationSupportRate, 1)
  assert.equal(result.sameEvidence, true)
  assert.equal(result.evidenceTokens <= 7000, true)
  assert.equal(result.evidenceTokenBudget, 7000)
  await service.close()
})
