import test from 'node:test'
import assert from 'node:assert/strict'
import {createContextStore} from '../src/context/store.js'
import {createContextVectorIndex} from '../src/context/vector-index.js'
import {mkdtemp,rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

test('backfill indexes existing memories and model switches rebuild vectors',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'agentos-vector-backfill-'))
 const store=createContextStore({dbPath:path.join(dir,'context.db')})
 const source=content=>({content,kind:'test',actorRole:'human',complete:true})
 store.saveMemory({scopeId:'local:test',content:'first fact',kind:'fact',source:source('first')})
 store.saveMemory({scopeId:'local:test',content:'second fact',kind:'fact',source:source('second')})
 let model='model-a'
 const provider={getModelName:()=>model,isConfigured:async()=>true,embedQuery:async text=>[text.length%7+1,1]}
 const index=createContextVectorIndex({dbPath:path.join(dir,'vectors.db'),provider,listMemories:input=>store.listRetrievalMemories(input)})
 t.after(async()=>{await index.close();store.close();await rm(dir,{recursive:true,force:true})})
 assert.equal(await index.backfill('local:test'),2)
 assert.equal((await index.search({scopeId:'local:test',query:'first',limit:5})).length,2)
 model='model-b'
 await index.backfill('local:test')
 assert.equal((await index.search({scopeId:'local:test',query:'first',limit:5})).length,2)
})
