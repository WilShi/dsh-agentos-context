import test from 'node:test'
import assert from 'node:assert/strict'
import {createContextStore} from '../src/context/store.js'
import {createContextService} from '../src/context/service.js'
import {memoryState, temporalActive} from '../src/context/lifecycle.js'
import {CONTEXT_RPC_ENDPOINTS} from '../src/context/rpc-route.ts'

const legacy = {list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}

test('lifecycle states distinguish current, disputed, superseded, expired and future', () => {
  const now = Date.now()
  assert.equal(memoryState({lifecycle:'active', epistemic:'supported'}), 'current')
  assert.equal(memoryState({lifecycle:'candidate'}), 'candidate')
  assert.equal(memoryState({lifecycle:'active', epistemic:'contested'}), 'disputed')
  assert.equal(memoryState({lifecycle:'retired', metadata:{supersededBy:'memory:new'}}), 'superseded')
  assert.equal(memoryState({lifecycle:'retired', validTo:now-1}), 'expired')
  assert.equal(memoryState({lifecycle:'active', validFrom:now+1000}), 'future')
  assert.equal(memoryState({lifecycle:'retired', epistemic:'refuted'}), 'refuted')
  assert.equal(memoryState({lifecycle:'active', metadata:{frozen:true}}), 'frozen')
  assert.equal(temporalActive({lifecycle:'retired'}, now, false, true), true)
  assert.equal(temporalActive({lifecycle:'retired'}, now, false, false), false)
})

test('review transitions preserve history and filter disputed and superseded correctly', async t => {
  const store = createContextStore({dbPath:':memory:'})
  const service = createContextService({store, legacy, config:{}, defaultScope:()=> 'local:test'})
  t.after(() => service.close())
  const saved = service.saveMemory({scopeId:'local:test', content:'用户偏好简洁回答', kind:'preference'})
  const disputed = await service.reviewMemory({scopeId:'local:test', id:saved.id, expectedRevision:1, action:'dispute', reason:'conflicting evidence'})
  assert.equal(disputed.state, 'disputed')
  assert.equal(disputed.epistemic, 'contested')
  assert.equal((await service.search({scopeId:'local:test', query:'简洁回答', limit:5})).length, 0)
  assert.equal((await service.search({scopeId:'local:test', query:'简洁回答', limit:5, includeDisputed:true})).length, 1)
  const confirmed = await service.reviewMemory({scopeId:'local:test', id:saved.id, expectedRevision:2, action:'confirm', reason:'human confirmed'})
  assert.equal(confirmed.state, 'current')
  const replacement = service.saveMemory({scopeId:'local:test', content:'用户偏好详细回答', kind:'preference'})
  const superseded = await service.reviewMemory({scopeId:'local:test', id:saved.id, expectedRevision:3, action:'supersede', supersededBy:replacement.id, reason:'replaced by newer preference'})
  assert.equal(superseded.state, 'superseded')
  assert.equal(superseded.metadata.supersededBy, replacement.id)
  assert.equal((await service.search({scopeId:'local:test', query:'简洁回答', limit:5})).some(hit=>hit.id===saved.id), false)
  assert.equal((await service.search({scopeId:'local:test', query:'简洁回答', limit:5, includeHistorical:true})).some(hit=>hit.id===saved.id), true)
  const restored = await service.reviewMemory({scopeId:'local:test', id:saved.id, expectedRevision:4, action:'restore', reason:'review again'})
  assert.equal(restored.state, 'candidate')
  const confirmedAgain = await service.reviewMemory({scopeId:'local:test', id:saved.id, expectedRevision:5, action:'confirm', reason:'confirmed again'})
  assert.equal(confirmedAgain.state, 'current')
  await assert.rejects(service.reviewMemory({scopeId:'local:test', id:saved.id, expectedRevision:1, action:'confirm', reason:'stale'}), {code:'VERSION_CONFLICT'})
  assert.equal(store.versions('local:test', saved.id).length, 6)
})

test('memory review RPC is registered', () => {
  assert.equal(CONTEXT_RPC_ENDPOINTS.includes('memory/review'), true)
})

test('runtime control RPC endpoints are registered', () => {
  assert.equal(CONTEXT_RPC_ENDPOINTS.includes('runtime/get'), true)
  assert.equal(CONTEXT_RPC_ENDPOINTS.includes('runtime/control'), true)
})
