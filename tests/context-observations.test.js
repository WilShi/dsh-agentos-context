import test from 'node:test'
import assert from 'node:assert/strict'
import {createContextStore} from '../src/context/store.js'
import {createContextService} from '../src/context/service.js'
import {deriveObservations} from '../src/context/observations.js'
import {groupEntitiesForResolution, resolveEntityDuplicates} from '../src/context/entity-resolution.js'
import {createConsolidationWorker} from '../src/context/consolidation-worker.js'

const legacy = {list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}

test('Chinese and English observations preserve type, language, evidence and idempotency', () => {
  const chinese = deriveObservations([
    {id:'a',lifecycle:'active',kind:'preference',content:'用户偏好简洁回答'},
    {id:'b',lifecycle:'active',kind:'preference',content:'用户偏好简洁回答'},
  ])
  assert.equal(chinese[0].observationType, 'preference-trend')
  assert.equal(chinese[0].language, 'zh')
  assert.equal(chinese[0].lifecycle, 'candidate')
  assert.deepEqual(chinese[0].derivedFrom, ['a','b'])
  const english = deriveObservations([
    {id:'c',lifecycle:'active',kind:'outcome',content:'The deployment failed twice'},
    {id:'d',lifecycle:'active',kind:'outcome',content:'The deployment failed twice'},
  ])
  assert.equal(english[0].observationType, 'repeated-failure')
  assert.equal(english[0].language, 'en')
  assert.equal(english[0].derived, true)
  assert.equal(english[0].idempotencyKey, deriveObservations([{id:'c',lifecycle:'active',kind:'outcome',content:'The deployment failed twice'},{id:'d',lifecycle:'active',kind:'outcome',content:'The deployment failed twice'}])[0].idempotencyKey)
})

test('entity resolution merges aliases and rewrites relations with revisions', () => {
  const store = createContextStore({dbPath:':memory:'})
  const first = store.createEntity({scopeId:'local:test', name:'agentOS context', type:'Project', aliases:[]})
  const second = store.createEntity({scopeId:'local:test', name:'agentOS-context', type:'Project', aliases:['agentos']})
  const service = store.createEntity({scopeId:'local:test', name:'PostgreSQL', type:'Service', aliases:[]})
  assert.equal(groupEntitiesForResolution(store.listEntities({scopeId:'local:test',limit:100})).length, 1)
  assert.equal(groupEntitiesForResolution([{id:'a',name:'Alpha',type:'Project',aliases:['Shared']},{id:'b',name:'Beta',type:'Project',aliases:['Shared']}]).length, 1)
  const sourceMemory = store.saveMemory({scopeId:'local:test',content:'agentOS depends on PostgreSQL',kind:'fact'})
  const relation = store.createRelation({scopeId:'local:test',subjectId:second.id,predicate:'related_to',objectId:service.id,sourceId:sourceMemory.sourceId,quote:'agentOS depends on PostgreSQL'})
  const merged = resolveEntityDuplicates(store, 'local:test')
  assert.equal(merged[0].mergedIds.length, 1)
  assert.equal(store.getEntity('local:test', second.id).id, first.id)
  assert.equal(store.listRelations({scopeId:'local:test'}).some(row => row.subjectId === first.id && row.revision > relation.revision), true)
  store.close()
})

test('consolidation worker creates auditable observation candidates without auto-confirming', async t => {
  const store = createContextStore({dbPath:':memory:'})
  const service = createContextService({store, legacy, config:{}, defaultScope:()=> 'local:test'})
  t.after(() => service.close())
  const first = service.saveMemory({scopeId:'local:test',content:'用户偏好简洁回答',kind:'preference'})
  service.saveMemory({scopeId:'local:test',content:'用户偏好简洁回答',kind:'preference'})
  const worker = createConsolidationWorker({store, service, config:{consolidationMaxObservations:5}, logger:{warn(){}}})
  const result = await worker.runOnce('local:test')
  assert.equal(result.observations, 1)
  assert.equal(result.candidates, 1)
  const candidates = store.listMemories({scopeId:'local:test', lifecycle:'candidate', limit:10})
  assert.equal(candidates[0].metadata.observationType, 'preference-trend')
  assert.equal(candidates[0].metadata.derived, true)
  assert.equal(candidates[0].metadata.derivedFrom.length, 2)
  const handler = (await import('../src/context/rpc-service.js')).createContextRpcHandler({service, credentials:{}, config:{}, distiller:{}, sessions:undefined, consolidationWorker:worker})
  const rpcResult = await handler('consolidation/run', {scopeId:'local:test'}, new AbortController().signal)
  assert.equal(rpcResult.observations, 1)
  await worker.stop()
})
