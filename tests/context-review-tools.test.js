import test from 'node:test'
import assert from 'node:assert/strict'
import {createContextStore} from '../src/context/store.js'
import {createContextService} from '../src/context/service.js'
import {createBackendBridge} from '../src/context/backend-bridge.js'
import {registerTools} from '../src/tools.js'
import {createContextRpcHandler} from '../src/context/rpc-service.js'

test('public memory_review and disputed/historical search tools work in Chinese and English', async t => {
  const store = createContextStore({dbPath:':memory:'})
  const legacy = {list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}
  const service = createContextService({store, legacy, config:{}, defaultScope:()=> 'local:C:/project'})
  const backend = createBackendBridge({service, legacy, config:{}, defaultScope:()=> 'local:C:/project'})
  t.after(() => service.close())
  const tools = []
  registerTools({tools:{register(tool){tools.push(tool);return()=>{}}}}, {backend, config:{scopeId:'', maxRecallItems:8, maxBytes:8000, timeoutMs:1000}}, tool => tool)
  const execution = {signal:new AbortController().signal, agent:{session:{id:'s',header:{cwd:'C:/project'}}}}
  const save = await tools.find(tool=>tool.name==='memory_save').execute({content:'用户偏好简洁回答', kind:'preference', layer:'semantic'}, execution)
  const id = save.data.ids[0]
  const disputed = await tools.find(tool=>tool.name==='memory_review').execute({id, action:'dispute', expectedRevision:1, reason:'证据冲突'}, execution)
  assert.equal(disputed.data.state, 'disputed')
  const defaultSearch = await tools.find(tool=>tool.name==='memory_search').execute({query:'简洁回答', limit:5}, execution)
  assert.equal(defaultSearch.data.hits.length, 0)
  const disputedSearch = await tools.find(tool=>tool.name==='memory_search').execute({query:'简洁回答', limit:5, includeDisputed:true}, execution)
  assert.equal(disputedSearch.data.hits[0].state, 'disputed')
  const confirmed = await tools.find(tool=>tool.name==='memory_review').execute({id, action:'confirm', expectedRevision:2, reason:'human confirmed'}, execution)
  assert.equal(confirmed.data.state, 'current')
  const replacement = await tools.find(tool=>tool.name==='memory_save').execute({content:'User prefers detailed answers', kind:'preference', layer:'semantic'}, execution)
  const replacementId = replacement.data.ids[0]
  const superseded = await tools.find(tool=>tool.name==='memory_review').execute({id, action:'supersede', expectedRevision:3, supersededBy:replacementId, reason:'replaced by newer fact'}, execution)
  assert.equal(superseded.data.state, 'superseded')
  const historical = await tools.find(tool=>tool.name==='memory_search').execute({query:'简洁回答', limit:5, includeHistorical:true}, execution)
  assert.equal(historical.data.hits.some(hit=>hit.id===id&&hit.state==='superseded'), true)
  const restored = await tools.find(tool=>tool.name==='memory_review').execute({id, action:'restore', expectedRevision:4, reason:'review again'}, execution)
  assert.equal(restored.data.state, 'candidate')
  const stale = await tools.find(tool=>tool.name==='memory_review').execute({id, action:'confirm', expectedRevision:1, reason:'stale'}, execution)
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'version_conflict')
})

test('authenticated memory review RPC returns lifecycle state', async () => {
  const store = createContextStore({dbPath:':memory:'})
  const service = createContextService({store, legacy:{list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}, config:{}, defaultScope:()=> 'local:test'})
  const saved = service.saveMemory({scopeId:'local:test', content:'User prefers concise answers', kind:'preference'})
  const handler = createContextRpcHandler({service, credentials:{}, config:{}, distiller:{}, sessions:undefined})
  const result = await handler('memory/review', {scopeId:'local:test', id:saved.id, expectedRevision:1, action:'dispute', reason:'conflict'}, new AbortController().signal)
  assert.equal(result.item.state, 'disputed')
  await service.close()
})
