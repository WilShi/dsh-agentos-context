import test from 'node:test'
import assert from 'node:assert/strict'
import {createContextStore} from '../src/context/store.js'
import {createContextService} from '../src/context/service.js'
import {createBackendBridge} from '../src/context/backend-bridge.js'
import {registerTools} from '../src/tools.js'

test('session transport fields never leak into immutable memory write validation',async t=>{
 const store=createContextStore({dbPath:':memory:'})
 const legacy={list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}
 const service=createContextService({store,legacy,config:{},defaultScope:()=> 'local:C:/project'})
 const backend=createBackendBridge({service,legacy,config:{},defaultScope:()=> 'local:C:/project'})
 t.after(()=>service.close())
 const saved=service.saveMemory({scopeId:'local:C:/project',content:'initial fact',sessionId:'session-transport'},{actorRole:'human',kind:'manual'})
 assert.equal(saved.content,'initial fact')
 const tools=[]
 registerTools({tools:{register(tool){tools.push(tool);return()=>{}}}},{backend,config:{scopeId:'',maxRecallItems:8,maxBytes:8000,timeoutMs:1000}},tool=>tool)
 const execution={signal:new AbortController().signal,agent:{session:{id:'session-transport',header:{cwd:'C:/project'}}}}
 const revised=await tools.find(tool=>tool.name==='memory_revise').execute({id:saved.id,content:'corrected fact',reason:'correction'},execution)
 assert.equal(revised.ok,true)
 const reinforced=await service.reinforceMemory({scopeId:'local:C:/project',id:saved.id,sessionId:'session-transport',reason:'repeated evidence'},{sourceContent:'corrected fact',kind:'test'}, {})
 assert.equal(reinforced.revision,3)
 const transitioned=await service.transitionMemory({scopeId:'local:C:/project',id:saved.id,sessionId:'session-transport',expectedRevision:reinforced.revision,layer:'procedural',reason:'reusable guidance'}, {})
 assert.equal(transitioned.layer,'procedural')
 const retired=await tools.find(tool=>tool.name==='memory_retire').execute({id:saved.id,reason:'cleanup'},execution)
 assert.equal(retired.ok,true)
 assert.equal(store.getMemory('local:C:/project',saved.id).lifecycle,'retired')
})
