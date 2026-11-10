import test from 'node:test'
import assert from 'node:assert/strict'
import {createContextStore} from '../src/context/store.js'
import {createContextService} from '../src/context/service.js'
import {createContextRpcHandler} from '../src/context/rpc-service.js'

const legacy = {list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}

test('memory/distill preserves source chunks, metadata and candidate review', async () => {
  const store = createContextStore({dbPath:':memory:'})
  const service = createContextService({store, legacy, config:{}, defaultScope:()=> 'local:test'})
  const envelope = {memories:[{content:'用户偏好简洁回答',kind:'preference',layer:'semantic'}],entities:[],relations:[]}
  const handler = createContextRpcHandler({service,credentials:{},config:{},distiller:{distillEnvelope:async()=>envelope},sessions:undefined})
  const result = await handler('memory/distill',{scopeId:'local:test',content:'Session 1 (1 January 2023)\n用户偏好简洁回答',kind:'preference',metadata:{locomoSessionNumber:1}},new AbortController().signal)
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].lifecycle, 'candidate')
  assert.equal(result.items[0].metadata.locomoSessionNumber, 1)
  assert.equal(result.items[0].source.content.includes('用户偏好简洁回答'), true)
  const confirmed = await service.reviewMemory({scopeId:'local:test',id:result.items[0].id,expectedRevision:1,action:'confirm',reason:'review distilled fact'})
  assert.equal(confirmed.lifecycle, 'active')
  assert.equal((await service.search({scopeId:'local:test',query:'简洁回答',limit:3})).length, 1)
  await service.close()
})

test('memory/distill chunks long sessions without dropping source text', async () => {
  const store = createContextStore({dbPath:':memory:'})
  const service = createContextService({store, legacy, config:{}, defaultScope:()=> 'local:test'})
  const chunks = []
  const handler = createContextRpcHandler({service,credentials:{},config:{},distiller:{distillEnvelope:async chunk=>{chunks.push(chunk);return{memories:[{content:'事实 '+chunks.length,kind:'fact',layer:'semantic'}],entities:[],relations:[]}}},sessions:undefined})
  const text = 'Session 1 (1 January 2023)\n' + 'a'.repeat(1900) + '\nSecond turn'
  const result = await handler('memory/distill',{scopeId:'local:test',content:text,kind:'fact'},new AbortController().signal)
  assert.equal(result.chunks > 1, true)
  assert.equal(result.items.length, chunks.length)
  assert.equal(result.items[0].source.content.includes('Session 1'), true)
  await service.close()
})

test('memory/distill mode turns preserves exact turns, dates and active evidence', async () => {
  const store = createContextStore({dbPath:':memory:'})
  const service = createContextService({store, legacy, config:{}, defaultScope:()=> 'local:test'})
  const handler = createContextRpcHandler({service,credentials:{},config:{},distiller:{},sessions:undefined})
  const text = 'Session 28 (7:36 pm on 21 October, 2022)\n[D28:19] James: My mother came to see me with her army friend two days ago.\n[D28:20] James: We had fun.'
  const result = await handler('memory/distill',{scopeId:'local:test',content:text,kind:'fact',mode:'turns',metadata:{locomoSessionNumber:28}},new AbortController().signal)
  assert.equal(result.items.length, 2)
  assert.equal(result.items[0].lifecycle, 'active')
  assert.equal(result.items[0].metadata.diaId, 'D28:19')
  assert.equal(result.items[0].validFrom, Date.UTC(2022,9,21))
  assert.equal(result.items[0].source.content.includes('My mother came'), true)
  assert.equal(result.items[0].metadata.contextWindow, 1)
  assert.equal(result.items[0].content.includes('We had fun'), true)
  const hits = await service.search({scopeId:'local:test',query:'mother army friend',limit:2})
  assert.equal(hits.length > 0, true)
  assert.equal(hits.some(row => row.source.content.includes('My mother came')), true)
  await service.close()
})

test('memory/distill reports missing distiller clearly', async () => {
  const store = createContextStore({dbPath:':memory:'})
  const service = createContextService({store, legacy, config:{}, defaultScope:()=> 'local:test'})
  const handler = createContextRpcHandler({service,credentials:{},config:{},distiller:{},sessions:undefined})
  await assert.rejects(handler('memory/distill',{scopeId:'local:test',content:'fact'},new AbortController().signal), {code:'DISTILL_UNAVAILABLE'})
  await service.close()
})
