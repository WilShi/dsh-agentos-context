import test from 'node:test'
import assert from 'node:assert/strict'
import {createContextStore} from '../src/context/store.js'
import {createContextService} from '../src/context/service.js'

test('prewarmed cache updates incrementally without rereading the full corpus',async t=>{
 const store=createContextStore({dbPath:':memory:'})
 let reads=0
 const original=store.listMemoriesForExport
 const countingStore=Object.create(store)
 Object.defineProperty(countingStore,'listMemoriesForExport',{value:input=>{reads++;return original(input)},configurable:true})
 const legacy={list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}
 const service=createContextService({store:countingStore,legacy,config:{},defaultScope:()=> 'local:test'})
 t.after(()=>service.close())
 service.saveMemory({scopeId:'local:test',content:'first project fact',kind:'fact'})
 service.prewarm('local:test')
 assert.equal(reads,1)
 const second=service.saveMemory({scopeId:'local:test',content:'second unique fact',kind:'fact'})
 assert.equal(reads,1)
 assert.equal((await service.search({scopeId:'local:test',query:'second unique',limit:5}))[0].id,second.id)
 await service.reviseMemory({scopeId:'local:test',id:second.id,expectedRevision:1,content:'revised unique fact',reason:'test revision'})
 assert.equal(reads,1)
 assert.equal((await service.search({scopeId:'local:test',query:'revised unique',limit:5}))[0].id,second.id)
 await service.retireMemory({scopeId:'local:test',id:second.id,expectedRevision:2,reason:'test cleanup'})
 assert.equal(reads,1)
 assert.equal((await service.search({scopeId:'local:test',query:'revised unique',limit:5})).length,0)
})

test('a prewarmed service refreshes after another writer changes the shared store',async t=>{
 const store=createContextStore({dbPath:':memory:'})
 const legacy={list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}
 const service=createContextService({store,legacy,config:{},defaultScope:()=> 'local:test'})
 t.after(()=>service.close())
 service.saveMemory({scopeId:'local:test',content:'initial fact',kind:'fact'})
 service.prewarm('local:test')
 store.saveMemory({scopeId:'local:test',content:'external writer fact',kind:'fact'})
 const hits=await service.search({scopeId:'local:test',query:'external writer',limit:5})
 assert.equal(hits.length,1)
 assert.equal(hits[0].content,'external writer fact')
})

test('cold retrieval pages past the interactive 500-row limit',async t=>{
 const store=createContextStore({dbPath:':memory:'})
 const legacy={list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}
 const service=createContextService({store,legacy,config:{},defaultScope:()=> 'local:test'})
 t.after(()=>service.close())
 for(let i=0;i<500;i++)service.saveMemory({scopeId:'local:test',content:'shared project fact '+i,kind:'fact'})
 service.saveMemory({scopeId:'local:test',content:'final unique fact',kind:'fact'})
 service.prewarm('local:test')
 const hits=await service.search({scopeId:'local:test',query:'final unique',limit:5})
 assert.equal(hits.length,1)
 assert.equal(hits[0].content,'final unique fact')
})

test('invalidation preserves identical warm and cold BM25 statistics and future validity activates without rebuild',async t=>{
 const store=createContextStore({dbPath:':memory:'})
 const legacy={list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}
 const warm=createContextService({store,legacy,config:{},defaultScope:()=> 'local:test'})
 const cold=createContextService({store,legacy,config:{},defaultScope:()=> 'local:test'})
 t.after(()=>warm.close());t.after(()=>cold.close())
 const first=warm.saveMemory({scopeId:'local:test',content:'alpha project detail',kind:'fact'})
 warm.saveMemory({scopeId:'local:test',content:'other project detail',kind:'fact'})
 warm.prewarm('local:test')
 await warm.invalidateMemory({scopeId:'local:test',id:first.id,expectedRevision:1,validFrom:Date.now()-10000,validTo:Date.now()-1000,reason:'invalidate for comparison'},{actorRole:'human'})
 const warmHits=await warm.search({scopeId:'local:test',query:'other project',limit:5})
 const coldHits=await cold.search({scopeId:'local:test',query:'other project',limit:5})
 assert.deepEqual(warmHits.map(hit=>({id:hit.id,score:hit.metadata.retrievalScore})),coldHits.map(hit=>({id:hit.id,score:hit.metadata.retrievalScore})))
 const future=warm.saveMemory({scopeId:'local:test',content:'future activation fact',kind:'fact',validFrom:Date.now()+40})
 assert.equal((await warm.search({scopeId:'local:test',query:'future activation',limit:5})).length,0)
 await new Promise(resolve=>setTimeout(resolve,70))
 assert.equal((await warm.search({scopeId:'local:test',query:'future activation',limit:5}))[0].id,future.id)
})
