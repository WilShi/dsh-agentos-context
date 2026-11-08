import test from 'node:test'
import assert from 'node:assert/strict'
import {tokenize,createBm25Index,createRetriever,fuseRankings,temporalActive,diversify,rankMemories,rescueTail} from '../src/context/retrieval.js'

test('tokenizer adds light stems and ordered phrase features without stop-word noise',()=>{
 const tokens=tokenize('The children were reading books and later drove home')
 assert.ok(tokens.includes('children'));assert.ok(tokens.some(x=>x==='read'||x==='reading'))
 assert.ok(tokens.some(x=>x.includes('_')))
 assert.ok(!tokens.includes('the'));assert.ok(!tokens.includes('and'))
})

test('BM25 ranks the relevant document first and caches the index across queries',()=>{
 const docs=[{id:'a',content:'The deployment requires explicit human approval'},{id:'b',content:'A humorous story about a cat'}]
 const retriever=createRetriever(docs)
 assert.equal(retriever.search('deployment approval',1)[0].id,'a')
 assert.equal(retriever.search('cat story',1)[0].id,'b')
 retriever.update([{id:'c',content:'PostgreSQL is our project database'}])
 assert.equal(retriever.search('project database',1)[0].id,'c')
})

test('temporal validity closes facts at validTo without changing transaction history',()=>{
 const now=10_000,row={lifecycle:'active',epistemic:'supported',validFrom:1_000,validTo:8_000,expiresAt:null}
 assert.equal(temporalActive(row,7_000),true);assert.equal(temporalActive(row,9_000),false)
 assert.equal(temporalActive({...row,validTo:null,lifecycle:'retired'},7_000),false)
 assert.equal(rankMemories('fact',[{...row,id:'old',content:'old fact'}],{now:9_000}).length,0)
})

test('RRF fusion preserves provenance and does not let a weak semantic score dilute lexical evidence',()=>{
 const row={id:'m',content:'alpha deployment',layer:'semantic',importance:.7,lifecycle:'active',recordedAt:Date.now()}
 const rows=fuseRankings([{mode:'lexical',weight:1.2,hits:[{...row,score:1}]},{mode:'semantic',weight:1,hits:[{...row,score:.1}]}],{query:'alpha',limit:5})
 assert.equal(rows.length,1);assert.deepEqual(rows[0].metadata.searchModes,['lexical','semantic'])
 assert.ok(rows[0].metadata.rankScore>.8)
})

test('MMR diversification suppresses near duplicates but can backfill when needed',()=>{
 const rows=[{id:'a',content:'Use PostgreSQL for the project database'},{id:'b',content:'Use PostgreSQL for the project database'},{id:'c',content:'Prefer concise answers'}]
 const diverse=diversify(rows,2)
 assert.equal(diverse.length,2);assert.ok(diverse.some(x=>x.id==='c'))
})

test('a two-thousand-document cached retrieval stays bounded and deterministic',()=>{
 const docs=Array.from({length:2000},(_,i)=>({id:'m'+i,content:i===1999?'unique production migration checklist':'general project note '+i,lifecycle:'active',recordedAt:i}))
 const retriever=createRetriever(docs),started=Date.now(),first=retriever.search('production migration checklist',5)
 assert.equal(first[0].id,'m1999');assert.deepEqual(retriever.search('production migration checklist',5).map(x=>x.id),first.map(x=>x.id))
 assert.ok(Date.now()-started<2000,'unexpected unbounded retrieval work')
})

test('inferential tail rescue preserves the top three and leaves other queries unchanged',()=>{
 const rows=Array.from({length:12},(_,index)=>{
  const id=index===11?'gold':'r'+index
  const score=index<3?.9-index*.1:.1
  return{id,content:id==='gold'?'Nate says Hey Jo to Joanna':'unrelated filler',score,metadata:{rankScore:score}}
 })
 const rescued=rescueTail(rows,'What nickname does Nate use for Joanna?')
 assert.deepEqual(rescued.slice(0,3).map(row=>row.id),rows.slice(0,3).map(row=>row.id))
 assert.equal(rescued[3].id,'gold')
 assert.ok(rescued[3].metadata.legacyBroadScore>0)
 const untouched=rescueTail(rows,'When does Nate call Joanna?')
 assert.deepEqual(untouched.map(row=>row.id),rows.map(row=>row.id))
})

test('incremental BM25 updates match a full rebuild after add, replace and remove',()=>{
 const docs=Array.from({length:100},(_,i)=>({id:'doc-'+i,revision:1,content:'project alpha document '+i+' health lifestyle programming'}))
 const incremental=createBm25Index(docs)
 docs.push({id:'doc-new',revision:1,content:'national park outdoors hiking nature'})
 incremental.upsert(docs.at(-1))
 docs[0]={id:'doc-0',revision:2,content:'political leaning liberal community support'}
 incremental.upsert(docs[0])
 const removed=docs.splice(5,1)[0]
 assert.equal(incremental.remove(removed.id),true)
 const rebuilt=createBm25Index(docs)
 for(const query of ['health lifestyle','national park','political support','missing phrase']){
  const left=incremental.search(query,10),right=rebuilt.search(query,10)
  assert.deepEqual(left.map(x=>x.id),right.map(x=>x.id))
  for(let i=0;i<left.length;i++)assert.ok(Math.abs(left[i].score-right[i].score)<1e-12)
 }
 assert.equal(incremental.size,docs.length)
})

test('index rejects stale revisions and cold duplicate ids retain only latest content',()=>{
 const index=createBm25Index([{id:'x',revision:1,content:'oldtoken'},{id:'x',revision:2,content:'newtoken'}])
 assert.equal(index.size,1)
 assert.equal(index.search('oldtoken').length,0)
 assert.equal(index.search('newtoken').length,1)
 assert.equal(index.upsert({id:'x',revision:1,content:'oldtoken'}),false)
 index.remove('x')
 assert.equal(index.upsert({id:'x',revision:1,content:'oldtoken'}),false)
 assert.equal(index.upsert({id:'x',revision:3,content:'latesttoken'}),true)
 assert.equal(index.size,1)
 assert.equal(index.search('latesttoken').length,1)
})

test('temporal filtering happens before candidate truncation',()=>{
 const expired=Array.from({length:51},(_,i)=>({id:'expired-'+i,revision:1,content:'shared health problems',importance:1,expiresAt:Date.now()-1000}))
 const valid={id:'valid',revision:1,content:'shared health problems',importance:0,expiresAt:null}
 const hits=rankMemories('shared health',[...expired,valid],{limit:10})
 assert.equal(hits.length,1)
 assert.equal(hits[0].id,'valid')
})

test('missing-id removal does not block first add, scope ids stay independent, and tombstones advance',()=>{
 const empty=createBm25Index([])
 assert.equal(empty.remove('new-id'),false)
 assert.equal(empty.upsert({id:'new-id',revision:1,content:'first'}),true)
 assert.equal(empty.upsert({id:'new-id',revision:1,content:'first'}),true)
 assert.throws(()=>empty.upsert({id:'new-id',revision:1,content:'different'}),{code:'VERSION_CONFLICT'})
 const scoped=createBm25Index([
  {id:'same',scopeId:'local:a',revision:1,content:'alpha'},
  {id:'same',scopeId:'local:b',revision:1,content:'beta'},
 ])
 assert.equal(scoped.size,2)
 assert.equal(scoped.remove('same',{scopeId:'local:a',revision:3}),true)
 assert.equal(scoped.upsert({id:'same',scopeId:'local:a',revision:3,content:'retired'}),false)
 assert.equal(scoped.upsert({id:'same',scopeId:'local:a',revision:4,content:'next'}),true)
 assert.equal(scoped.search('beta').length,1)
})

test('stale tombstones cannot delete newer revisions and replacement is exact-scope',()=>{
 const index=createBm25Index([
  {id:'same',scopeId:'local:a',revision:3,content:'new alpha',lifecycle:'active'},
  {id:'same',scopeId:'local:b',revision:1,content:'beta',lifecycle:'active'},
 ])
 assert.equal(index.remove('same',{scopeId:'local:a',revision:2}),false)
 assert.equal(index.size,2)
 assert.equal(index.upsert({id:'same',scopeId:'local:a',revision:3,content:'new alpha',lifecycle:'active'}),true)
 assert.throws(()=>index.upsert({id:'same',scopeId:'local:a',revision:3,content:'new alpha',lifecycle:'retired'}),{code:'VERSION_CONFLICT'})
 const mixed=createBm25Index([{id:'same',revision:1,content:'unscoped'}])
 mixed.upsert({id:'same',scopeId:'local:b',revision:2,content:'scoped beta'})
 assert.equal(mixed.size,2)
 assert.throws(()=>createBm25Index([
  {id:'x',revision:1,content:'same',lifecycle:'active'},
  {id:'x',revision:1,content:'same',lifecycle:'retired'},
 ]),{code:'VERSION_CONFLICT'})
})

test('same-revision recency and provenance conflicts are rejected',()=>{
 const index=createBm25Index([{id:'x',revision:3,content:'same',recordedAt:1}])
 assert.throws(()=>index.upsert({id:'x',revision:3,content:'same',recordedAt:999}),{code:'VERSION_CONFLICT'})
 assert.throws(()=>createBm25Index([
  {id:'x',revision:3,content:'same',recordedAt:1},
  {id:'x',revision:3,content:'same',recordedAt:999},
 ]),{code:'VERSION_CONFLICT'})
})
