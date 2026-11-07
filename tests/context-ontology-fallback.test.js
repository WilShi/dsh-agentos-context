import test from 'node:test'
import assert from 'node:assert/strict'
import {extractFallbackOntology} from '../src/fallback-extractor.js'

test('fallback ontology extracts only explicit services and source-backed relations',()=>{
 const result=extractFallbackOntology('agentOS context depends on PostgreSQL')
 assert.equal(result.entities.some(x=>x.name==='agentOS context'&&x.type==='Project'),true)
 assert.equal(result.entities.some(x=>x.name==='PostgreSQL'&&x.type==='Service'),true)
 assert.deepEqual(result.relations,[{subject:'agentOS context',predicate:'depends_on',object:'PostgreSQL',quote:'agentOS context depends on PostgreSQL'}])
 const empty=extractFallbackOntology('继续')
 assert.deepEqual(empty,{entities:[],relations:[]})
})
import {registerCapture} from '../src/capture.js'

test('capture creates source-backed ontology candidates without a remote distiller',async()=>{
 let handler,ontologyInput
 const backend={captureSource:async()=>({id:'memory:1'}),captureOntologyCandidates:async input=>{ontologyInput=input;return{entities:2,relations:1}}}
 const ctx={on(_name,fn){handler=fn;return()=>{}},logger:{warn(){}}}
 registerCapture(ctx,backend,{scopeId:'local:test',capturePrompts:true,distillOnCapture:false,ontologyEnabled:true,flushOnCapture:true,requestTimeoutMs:1000},{})
 const question={id:'q',role:'user',source:{kind:'user'},content:[{type:'text',text:'agentOS context depends on PostgreSQL，我决定采用这个架构'}]}
 await handler({agent:{session:{id:'s',header:{cwd:'C:/project'}}},messages:[question]},async()=>({kind:'enter',messages:[question]}))
 assert.equal(ontologyInput.sourceMemoryId,'memory:1')
 assert.equal(ontologyInput.entities.length,2)
 assert.equal(ontologyInput.relations.length,1)
})
