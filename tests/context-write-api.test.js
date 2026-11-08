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
