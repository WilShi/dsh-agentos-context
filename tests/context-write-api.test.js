import test from 'node:test'
import assert from 'node:assert/strict'
import {createContextStore} from '../src/context/store.js'
import {createContextService} from '../src/context/service.js'
import {createBackendBridge} from '../src/context/backend-bridge.js'
import {registerTools} from '../src/tools.js'

test('public memory_save supports kind, layer, importance, validity and idempotency; revisions are optimistic',async t=>{
 const store=createContextStore({dbPath:':memory:'})
 const legacy={list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}
 const service=createContextService({store,legacy,config:{autoConsolidate:true,dedupEnabled:true},defaultScope:()=> 'local:C:/project'})
 const backend=createBackendBridge({service,legacy,config:{autoConsolidate:true,dedupEnabled:true},defaultScope:()=> 'local:C:/project'})
 t.after(()=>service.close())
 const tools=[]
 registerTools({tools:{register(tool){tools.push(tool);return()=>{}}}},{backend,config:{scopeId:'',maxRecallItems:8,maxBytes:8000,timeoutMs:1000}},tool=>tool)
 const execution={signal:new AbortController().signal,agent:{session:{id:'s',header:{cwd:'C:/project'}}}}
 const now=Date.now()
 const saved=await tools.find(tool=>tool.name==='memory_save').execute({content:'Prefer concise answers',kind:'preference',layer:'semantic',importance:.8,validFrom:now-1000,validTo:now+100000,idempotencyKey:'pref-1'},execution)
 const id=saved.data.ids[0]
 const row=store.getMemory('local:C:/project',id)
 assert.equal(row.kind,'preference');assert.equal(row.layer,'semantic');assert.equal(row.importance,.8)
 assert.equal(row.validFrom,now-1000);assert.equal(row.validTo,now+100000)
 const duplicate=await tools.find(tool=>tool.name==='memory_save').execute({content:'Prefer concise answers',kind:'preference',layer:'semantic',importance:.8,validFrom:now-1000,validTo:now+100000,idempotencyKey:'pref-1'},execution)
 assert.equal(duplicate.ok,true,JSON.stringify(duplicate))
 assert.equal(duplicate.data.ids[0],id)
 assert.equal(store.getMemory('local:C:/project',id).revision,1,'idempotent replay must not reinforce or advance revision')
 const revised=await tools.find(tool=>tool.name==='memory_revise').execute({id,content:'Prefer very concise answers',reason:'clarify',expectedRevision:1},execution)
 assert.equal(revised.ok,true)
 const stale=await tools.find(tool=>tool.name==='memory_revise').execute({id,content:'stale overwrite',expectedRevision:1},execution)
 assert.equal(stale.ok,false);assert.equal(stale.code,'version_conflict')
 const retired=await tools.find(tool=>tool.name==='memory_retire').execute({id,reason:'done',expectedRevision:2},execution)
 assert.equal(retired.ok,true)
})

test('idempotent replay does not reinforce exact duplicates and tolerates candidate placement',async t=>{
 const store=createContextStore({dbPath:':memory:'})
 const legacy={list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}
 const config={autoConsolidate:true,dedupEnabled:true}
 const service=createContextService({store,legacy,config,defaultScope:()=> 'local:test'})
 const backend=createBackendBridge({service,legacy,config,defaultScope:()=> 'local:test'})
 t.after(()=>service.close())
 const first=await backend.remember({scopeId:'local:test',content:'exact existing memory',kind:'fact',layer:'semantic'})
 const replay1=await backend.remember({scopeId:'local:test',content:'exact existing memory',kind:'fact',layer:'semantic',idempotencyKey:'exact-replay'})
 const replay2=await backend.remember({scopeId:'local:test',content:'exact existing memory',kind:'fact',layer:'semantic',idempotencyKey:'exact-replay'})
 assert.deepEqual(replay1.ids,first.ids);assert.deepEqual(replay2.ids,first.ids)
 assert.equal(store.getMemory('local:test',first.ids[0]).revision,1)
 service.saveMemory({scopeId:'local:test',content:'candidate replay memory',kind:'preference',layer:'semantic',importance:.8,metadata:{purpose:'candidate',candidateFor:'memory:near',sourceType:'tool-record'},idempotencyKey:'candidate-replay'}, {actorRole:'tool',kind:'tool-record',lifecycle:'candidate',complete:true})
 const candidate=await backend.remember({scopeId:'local:test',content:'candidate replay memory',kind:'preference',layer:'semantic',importance:.8,metadata:{purpose:'candidate'},idempotencyKey:'candidate-replay'})
 assert.equal(candidate.ids.length,1)
 assert.equal(store.getMemory('local:test',candidate.ids[0]).lifecycle,'candidate')
 assert.equal(store.getMemory('local:test',candidate.ids[0]).revision,1)
})
