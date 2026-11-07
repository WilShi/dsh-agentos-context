import test from 'node:test'
import assert from 'node:assert/strict'
import {createObservability} from '../src/context/observability.js'
import {createContextVectorIndex} from '../src/context/vector-index.js'
import {mkdtemp,rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

test('metrics use nearest-rank percentiles and retain vector error codes',async t=>{
 const metrics=createObservability()
 metrics.recordSearch({latencyMs:10,hitCount:1})
 metrics.recordSearch({latencyMs:20,hitCount:0})
 metrics.recordVectorError('EMBEDDING_UPSTREAM')
 const snapshot=metrics.snapshot()
 assert.equal(snapshot.searches.latencyMs.p50,10)
 assert.equal(snapshot.searches.latencyMs.p95,20)
 assert.equal(snapshot.vectorErrors.EMBEDDING_UPSTREAM,1)
})

test('vector failures return an empty fallback while preserving the failure code',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'agentos-vector-error-'))
 const provider={
  embedQuery:async()=>{throw Object.assign(new Error('upstream down'),{code:'EMBEDDING_UPSTREAM'})},
 }
 const index=createContextVectorIndex({dbPath:path.join(dir,'vectors.db'),provider})
 const hits=await index.search({scopeId:'local:test',query:'failure',limit:3})
 assert.deepEqual(hits,[])
 assert.equal(index.lastError(),'EMBEDDING_UPSTREAM')
 await index.close();await rm(dir,{recursive:true,force:true})
})
