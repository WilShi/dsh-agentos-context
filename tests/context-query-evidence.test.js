import test from 'node:test'
import assert from 'node:assert/strict'
import {createContextStore} from '../src/context/store.js'
import {createContextService} from '../src/context/service.js'

const legacy = {list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}

test('historical and disputed query plans expose the right evidence', async t => {
  const store = createContextStore({dbPath:':memory:'})
  const service = createContextService({store, legacy, config:{}, defaultScope:()=> 'local:test'})
  t.after(() => service.close())
  const old = service.saveMemory({scopeId:'local:test', content:'用户以前偏好简短回答', kind:'preference'})
  const replacement = service.saveMemory({scopeId:'local:test', content:'用户现在偏好详细回答', kind:'preference'})
  await service.reviewMemory({scopeId:'local:test', id:old.id, expectedRevision:1, action:'supersede', supersededBy:replacement.id, reason:'newer preference'})
  const historical = await service.search({scopeId:'local:test', query:'以前用户偏好什么？', limit:5})
  assert.equal(historical.some(row => row.id === old.id && row.state === 'superseded'), true)
  await service.reviewMemory({scopeId:'local:test', id:replacement.id, expectedRevision:1, action:'dispute', reason:'conflicting evidence'})
  const disputed = await service.search({scopeId:'local:test', query:'用户偏好有什么争议？', limit:5})
  assert.equal(disputed.some(row => row.id === replacement.id && row.state === 'disputed'), true)
})

test('time ranges filter evidence by validity interval', async t => {
  const store = createContextStore({dbPath:':memory:'})
  const service = createContextService({store, legacy, config:{}, defaultScope:()=> 'local:test'})
  t.after(() => service.close())
  const old = service.saveMemory({scopeId:'local:test', content:'2023 年采用本地数据库', kind:'decision', validFrom:Date.UTC(2023,0,1)})
  const newer = service.saveMemory({scopeId:'local:test', content:'2024 年采用远程数据库', kind:'decision', validFrom:Date.UTC(2024,0,1)})
  const hits = await service.search({scopeId:'local:test', query:'2023 年采用了什么数据库？', limit:5})
  assert.equal(hits.some(row => row.id === old.id), true)
  assert.equal(hits.some(row => row.id === newer.id), false)
  const imported = service.saveMemory({scopeId:'local:test', content:'Calvin was in Tokyo in October 2023', kind:'fact'})
  const importedHits = await service.search({scopeId:'local:test', query:'Where was Calvin in October 2023?', limit:5})
  assert.equal(importedHits.some(row => row.id === imported.id), true)
})

test('procedural and multi-hop queries carry evidence plan metadata', async t => {
  const store = createContextStore({dbPath:':memory:'})
  const service = createContextService({store, legacy, config:{}, defaultScope:()=> 'local:test'})
  t.after(() => service.close())
  service.saveMemory({scopeId:'local:test', content:'部署失败后先检查数据库迁移，再重试服务', kind:'plan', layer:'procedural'})
  const procedural = await service.search({scopeId:'local:test', query:'部署失败后如何处理？', limit:3})
  assert.equal(procedural[0]?.metadata?.queryKind, 'procedural')
  const entity = store.createEntity({scopeId:'local:test', name:'agentOS context', type:'Project', aliases:[]})
  const database = store.createEntity({scopeId:'local:test', name:'PostgreSQL', type:'Service', aliases:[]})
  const source = service.saveMemory({scopeId:'local:test', content:'agentOS context depends on PostgreSQL', kind:'fact'})
  store.createRelation({scopeId:'local:test',subjectId:entity.id,predicate:'related_to',objectId:database.id,sourceId:source.sourceId,quote:'agentOS context depends on PostgreSQL'})
  const multiHop = await service.search({scopeId:'local:test', query:'agentOS context 与 PostgreSQL 有什么关系？', limit:5})
  assert.equal(multiHop.some(row => row.metadata?.multiHop === true), true)
})
