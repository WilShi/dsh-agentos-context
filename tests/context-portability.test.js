import test from 'node:test'
import assert from 'node:assert/strict'
import {exportMemoriesJsonl,parseMemoryImport,planImport,MEMORY_EXPORT_FORMAT} from '../src/context/portability.js'
import {createObservability,estimateTokens} from '../src/context/observability.js'
import {CONTEXT_RPC_ENDPOINTS} from '../src/context/rpc-route.ts'
import {createContextStore} from '../src/context/store.js'
import {createContextService} from '../src/context/service.js'

const memory={scopeId:'foreign:scope',id:'memory:one',revision:2,content:'Prefer concise answers',kind:'preference',layer:'semantic',importance:.8,expiresAt:null,validFrom:null,validTo:null,lifecycle:'active',epistemic:'supported',recordedAt:123,metadata:{team:'docs'},source:{content:'User prefers concise answers',kind:'human',actorRole:'human',complete:true,lineageId:'line-1',recordedAt:120}}

test('versioned JSONL roundtrip preserves fields but never trusts imported scope',()=>{
 const input=exportMemoriesJsonl([memory],{exportedAt:'2026-01-01T00:00:00Z'})
 assert.match(input,/agentos-context-memory\/v1/)
 const parsed=parseMemoryImport(input)
 assert.equal(parsed.total,1);assert.equal(parsed.format,'jsonl')
 const row=parsed.records[0]
 assert.equal(row.content,memory.content);assert.equal(row.kind,'preference');assert.equal(row.revision,undefined)
 assert.equal(row.scopeId,undefined);assert.equal(row.metadata.importedScope,'foreign:scope')
 assert.equal(row.source.lineageId,'line-1')
})

test('Markdown import classifies sections and skips secret-shaped entries',()=>{
 const parsed=parseMemoryImport('# Preferences\n- Prefer dark mode\n# Decisions\n1. Use SQLite\n- Authorization: Bearer demo-token-0123456789-keep-verbatim')
 assert.equal(parsed.records.length,2)
 assert.equal(parsed.records[0].kind,'preference');assert.equal(parsed.records[1].kind,'decision')
})

test('import planning supports skip, reinforce and revise deterministically',()=>{
 const {records}=parseMemoryImport(JSON.stringify([{content:'Same fact',kind:'fact'}]))
 const existing=[{id:'memory:old',revision:3,content:'Same fact'}]
 assert.equal(planImport(records,existing)[0].action,'skip')
 assert.equal(planImport(records,existing,{strategy:'reinforce'})[0].action,'reinforce')
 assert.equal(planImport(records,existing,{strategy:'revise'})[0].expectedRevision,3)
})

test('service import dry-run is side-effect free and real import writes only the requested scope',async t=>{
 const store=createContextStore({dbPath:':memory:'})
 const service=createContextService({store,legacy:{list:async()=>[],get:async()=>[],search:async()=>[]},config:{},defaultScope:()=> 'local:target'})
 t.after(()=>service.close())
 const content=JSON.stringify([{scopeId:'local:attacker',id:'memory:forged',content:'我们决定采用 SQLite。',kind:'decision',layer:'semantic'}])
 const preview=await service.importMemory({scopeId:'local:target',content,dryRun:true})
 assert.equal(preview.dryRun,true);assert.equal(preview.actions[0].action,'save')
 assert.equal(store.listMemories({scopeId:'local:target'}).length,0)
 const result=await service.importMemory({scopeId:'local:target',content})
 assert.equal(result.counts.save,1)
 const rows=store.listMemories({scopeId:'local:target'})
 assert.equal(rows.length,1);assert.equal(rows[0].metadata.importedScope,'local:attacker')
 assert.equal(store.listMemories({scopeId:'local:attacker'}).length,0)
 const exported=await service.exportMemory({scopeId:'local:target'})
 assert.equal(exported.count,1);assert.match(exported.content,/MEMORY_EXPORT_FORMAT|agentos-context-memory/)
})

test('portability and invalidation endpoints are registered in the live RPC route list',()=>{
 for(const endpoint of ['memory/invalidate','memory/export','memory/import','metrics'])assert.ok(CONTEXT_RPC_ENDPOINTS.includes(endpoint))
})

test('observability reports bounded latency and token metrics without retaining content',()=>{
 let now=1000
 const metrics=createObservability({capacity:2,now:()=>now})
 metrics.recordSearch({latencyMs:10,hitCount:0,channels:['lexical']})
 metrics.recordSearch({latencyMs:20,hitCount:2,channels:['semantic']})
 metrics.recordSearch({latencyMs:30,hitCount:1,channels:['lexical']})
 metrics.recordInjection({items:2,tokens:100,truncated:true})
 const snapshot=metrics.snapshot()
 assert.equal(snapshot.searches.count,2);assert.equal(snapshot.searches.zeroHits,0)
 assert.equal(snapshot.searches.latencyMs.p95,30);assert.equal(snapshot.injections.averageTokens,100)
 assert.equal(snapshot.channels.lexical,1)
 assert.ok(!JSON.stringify(snapshot).includes('secret query'))
 assert.ok(estimateTokens('中文字符')>=4)
})
