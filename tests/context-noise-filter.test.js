import test from 'node:test'
import assert from 'node:assert/strict'
import {createContextStore} from '../src/context/store.js'
import {createContextService} from '../src/context/service.js'
import {formatPreparedContext} from '../src/prepared-context.js'
import {isNoiseMemoryText,isRolePromptText} from '../src/fallback-extractor.js'
import {registerRecall} from '../src/recall.js'

const legacy={list:async()=>[],get:async()=>[],search:async()=>[],dispose:async()=>{}}

test('low-value captures and role prompts are excluded from retrieval and evidence',async t=>{
 const store=createContextStore({dbPath:':memory:'})
 const service=createContextService({store,legacy,config:{},defaultScope:()=> 'local:noise'})
 t.after(()=>service.close())
 service.saveMemory({scopeId:'local:noise',content:'继续',kind:'note'})
 service.saveMemory({scopeId:'local:noise',content:'好的',kind:'note'})
 service.saveMemory({scopeId:'local:noise',content:'你是研究型 teammate，在 Team Lead 的团队里负责调研。',kind:'note'})
 service.saveMemory({scopeId:'local:noise',content:'PostgreSQL',kind:'fact'})
 service.saveMemory({scopeId:'local:noise',content:'用户偏好简洁直接的回答',kind:'preference'})
 const hits=await service.search({scopeId:'local:noise',query:'PostgreSQL',limit:10})
 assert.equal(hits.length,1)
 assert.equal(hits[0].content,'PostgreSQL')
 const prepared=formatPreparedContext([
  {id:'a',content:'继续',scopeId:'local:noise'},
  {id:'b',content:'你是研究型 teammate，在 Team Lead 的团队里负责调研。',scopeId:'local:noise'},
  {id:'c',content:'PostgreSQL',scopeId:'local:noise'},
  {id:'d',content:'用户偏好简洁直接的回答',scopeId:'local:noise'},
 ],{maxBytes:8000,maxTokens:1600,maxItemChars:600,query:'PostgreSQL'})
 assert.equal(prepared.items.length,2)
 assert.equal(prepared.items[0].content,'PostgreSQL')
 assert.equal(isNoiseMemoryText('继续'),true)
 assert.equal(isNoiseMemoryText('A'),true)
 assert.equal(isRolePromptText('你是 DeepSeek Harness 团队的三位设计师之一'),true)
 assert.equal(isNoiseMemoryText('PostgreSQL'),false)
})

test('short acknowledgement queries do not trigger automatic recall',async()=>{
 let calls=0,handler
 const backend={search:async()=>{calls++;return[]},compatibilityWorkspaceScopes:async()=>[]}
 const ctx={on(_name,fn){handler=fn;return()=>{}},logger:{warn(){}}}
 registerRecall(ctx,backend,{scopeId:'',capturePrompts:true,recallEnabled:true,maxRecallItems:8,maxBytes:8000,requestTimeoutMs:1000},{})
 const question={id:'q',role:'user',source:{kind:'user'},content:[{type:'text',text:'继续'}]}
 const decision=await handler({messages:[question]},async()=>({kind:'enter',messages:[question]}))
 assert.equal(calls,0)
 assert.equal(decision.messages.length,1)
})
