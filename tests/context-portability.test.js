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

test('latest-only export and old multi-revision backup import keep one current record',()=>{
 const older={...memory,revision:1,content:'Outdated preference'}
 const exported=exportMemoriesJsonl([older,memory],{exportedAt:'2026-01-01T00:00:00Z'})
 const header=JSON.parse(exported.split('\n')[0])
 assert.equal(header.count,1);assert.equal(header.revisionPolicy,'latest-only')
 const oldBackup=[JSON.stringify({format:MEMORY_EXPORT_FORMAT}),...[older,memory].map(row=>JSON.stringify({type:'memory',data:row}))].join('\n')+'\n'
 const parsed=parseMemoryImport(oldBackup)
 assert.equal(parsed.total,1);assert.equal(parsed.records[0].content,memory.content)
 assert.deepEqual(parsed.records[0].importedSource,{id:memory.id,scopeId:memory.scopeId,revision:2})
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

test('service backup migrates only the latest revision without activating history',async t=>{
 const store=createContextStore({dbPath:':memory:'})
 const service=createContextService({store,legacy:undefined,config:{},defaultScope:()=> 'local:source'})
 t.after(()=>service.close())
 const original=service.saveMemory({scopeId:'local:source',content:'old synthetic fact',kind:'fact'})
 await service.reviseMemory({scopeId:'local:source',id:original.id,expectedRevision:1,content:'new synthetic fact',reason:'test'})
 const exported=await service.exportMemory({scopeId:'local:source'})
 assert.equal(exported.count,1);assert.equal(exported.revisionPolicy,'latest-only')
 const lines=exported.content.trim().split('\n');assert.equal(lines.length,2)
 const current=JSON.parse(lines[1]).data
 assert.equal(current.id,original.id);assert.equal(current.revision,2);assert.equal(current.content,'new synthetic fact')
 const preview=await service.importMemory({scopeId:'local:target',content:exported.content,dryRun:true})
 assert.equal(preview.total,1);assert.equal(preview.actions[0].action,'save')
 assert.equal(store.listMemoriesForExport({scopeId:'local:target'}).length,0)
 const imported=await service.importMemory({scopeId:'local:target',content:exported.content})
 assert.equal(imported.counts.save,1);assert.equal(imported.counts.error,0)
 const rows=store.listMemories({scopeId:'local:target',lifecycle:'active',limit:10})
 assert.equal(rows.length,1);assert.equal(rows[0].content,'new synthetic fact');assert.equal(rows[0].revision,1)
 assert.equal(rows[0].metadata.importedId,original.id);assert.equal(rows[0].metadata.importedScope,'local:source')
 assert.equal(store.listMemories({scopeId:'local:attacker'}).length,0)
})

test('service export pages beyond 500 records and dry-run remains side-effect free',async t=>{
 const store=createContextStore({dbPath:':memory:'})
 const service=createContextService({store,legacy:undefined,config:{},defaultScope:()=> 'local:bulk-source'})
 t.after(()=>service.close())
 for(let i=0;i<501;i++)store.saveMemory({scopeId:'local:bulk-source',content:'synthetic record '+i})
 const exported=await service.exportMemory({scopeId:'local:bulk-source'})
 assert.equal(exported.count,501);assert.equal(exported.revisionPolicy,'latest-only')
 const lines=exported.content.trim().split('\n');assert.equal(lines.length,502)
 assert.equal(new Set(lines.slice(1).map(line=>JSON.parse(line).data.id)).size,501)
 const preview=await service.importMemory({scopeId:'local:bulk-target',content:exported.content,dryRun:true})
 assert.equal(preview.total,501);assert.equal(preview.actions.length,200)
 assert.equal(store.listMemoriesForExport({scopeId:'local:bulk-target'}).length,0)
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
