import test from 'node:test'
import assert from 'node:assert/strict'
import {createContextService} from '../src/context/service.js'

const legacy = {list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}
function makeStore(rows) {
  return {
    listMemories: () => rows,
    getMemory: (_scope,id) => rows.find(row => row.id === id),
    getUsagePolicy: () => ({paused:false,excludedIds:[],preferredIds:[]}),
    getScopeVersion: () => 1,
    listEntities: () => [],
    graph: () => ({nodes:[],edges:[]}),
    close() {},
  }
}
function memory(id, content, sessionId) {
  return {id,scopeId:'a',revision:1,content,kind:'note',lifecycle:'active',epistemic:'unverified',recordedAt:1,metadata:sessionId?{locomoSessionId:sessionId}:{},sourceId:'source:'+id}
}

test('session diversification leaves room for other relevant sessions', async () => {
  const rows = [memory('s1a','shared interest alpha','s1'),memory('s1b','shared interest alpha','s1'),memory('s1c','shared interest alpha','s1'),memory('s2a','shared interest alpha','s2')]
  const service = createContextService({store:makeStore(rows),legacy,config:{sessionDiversityEnabled:true},defaultScope:()=> 'a'})
  const hits = await service.search({scopeId:'a',query:'shared interest',limit:10})
  assert.equal(hits.filter(row => row.metadata.locomoSessionId === 's1').length <= 2, true)
  assert.equal(hits.some(row => row.metadata.locomoSessionId === 's2'), true)
  await service.close()
})

test('strong BM25 match skips optional semantic work but weak match keeps fallback', async () => {
  const rows = [memory('exact','unique exact phrase')]
  let calls = 0
  const vectorIndex = {search:async()=>{calls++;return[]}}
  const service = createContextService({store:makeStore(rows),legacy,vectorIndex,config:{semanticSkipIfStrongBm25:true},defaultScope:()=> 'a'})
  const strong = await service.search({scopeId:'a',query:'unique exact phrase',limit:3})
  assert.equal(strong[0].id, 'exact')
  assert.equal(calls, 0)
  const weak = await service.search({scopeId:'a',query:'semantically different',limit:3})
  assert.equal(calls > 0, true)
  assert.equal(Array.isArray(weak), true)
  await service.close()
})

test('semantic and legacy retrieval overlap instead of serializing', async () => {
  const rows = [memory('exact','unique exact phrase')]
  const vectorIndex = {search:async()=>{await new Promise(resolve=>setTimeout(resolve,60));return[]}}
  const slowLegacy = {...legacy, search:async()=>{await new Promise(resolve=>setTimeout(resolve,60));return[]}}
  const service = createContextService({store:makeStore(rows),legacy:slowLegacy,vectorIndex,config:{semanticSkipIfStrongBm25:false},defaultScope:()=> 'a'})
  const started = Date.now()
  await service.search({scopeId:'a',query:'unique exact phrase',limit:3})
  assert.equal(Date.now()-started < 115, true)
  await service.close()
})
