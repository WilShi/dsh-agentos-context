import test from 'node:test'
import assert from 'node:assert/strict'
import {createContextStore} from '../src/context/store.js'
import {createContextService} from '../src/context/service.js'

const legacy={list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}
const source=content=>({content,kind:'test',actorRole:'human',complete:true})

test('workspace working memory survives a session switch while run working memory stays private',async t=>{
 const store=createContextStore({dbPath:':memory:'})
 const service=createContextService({store,legacy,config:{recallEnabled:true,ontologyEnabled:false},defaultScope:()=> 'local:workspace'})
 t.after(()=>service.close())
 service.saveMemory({scopeId:'local:workspace',content:'workspace deployment checklist',kind:'plan',layer:'working',expiresAt:Date.now()+60_000},{actorRole:'human',kind:'manual'})
 service.saveMemory({scopeId:'run:session-a',content:'private run deployment checklist',kind:'plan',layer:'working',expiresAt:Date.now()+60_000},{actorRole:'human',kind:'manual'})
 const workspace=await service.search({scopeId:'local:workspace',query:'workspace deployment checklist',sessionId:'session-b',limit:5})
 assert.equal(workspace.length,1)
 const wrongRun=await service.search({scopeId:'run:session-a',query:'private run deployment checklist',sessionId:'session-b',limit:5})
 assert.equal(wrongRun.length,0)
 const ownRun=await service.search({scopeId:'run:session-a',query:'private run deployment checklist',sessionId:'session-a',limit:5})
 assert.equal(ownRun.length,1)
})

test('retrieval reads beyond the legacy 500-row page and invalidation closes validity without deleting history',async t=>{
 let now=10_000
 const store=createContextStore({dbPath:':memory:',now:()=>now})
 t.after(()=>store.close())
 for(let i=0;i<520;i++)store.saveMemory({scopeId:'local:scale',content:'scale record '+i,kind:'note',source:source('scale '+i)})
 assert.equal(store.listRetrievalMemories({scopeId:'local:scale',limit:1000}).length,520)
 const memory=store.saveMemory({scopeId:'local:scale',content:'old deployment region',kind:'fact',validFrom:1_000,source:source('old region')})
 const closed=store.invalidateMemory({scopeId:'local:scale',id:memory.id,expectedRevision:memory.revision,validTo:8_000,reason:'Region changed.'})
 assert.equal(closed.revision,2)
 assert.equal(closed.validTo,8_000)
 assert.equal(store.getMemory('local:scale',memory.id,{validAt:7_000}).content,'old deployment region')
 assert.equal(store.getMemory('local:scale',memory.id,{validAt:9_000}),undefined)
 assert.equal(store.versions('local:scale',memory.id).length,2)
})
