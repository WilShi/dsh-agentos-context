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
