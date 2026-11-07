import test from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import path from 'node:path';import {makeKnowledgeTools} from '../src/tools-knowledge.js';import {LibKnowledgeStore,loadSqliteVecExtension} from '../src/knowledge-store.js';
test('explicit local knowledge uploads preserve credential-shaped filenames and metadata',async()=>{for(const args of [{content:'safe',filename:'Authorization Bearer abcdefgh12345678',metadata:{}},{content:'safe',filename:'notes.md',metadata:{authorization:'Basic dXNlcjpwYXNzd29yZA=='}}]){const calls=[];const tool=makeKnowledgeTools({uploadDocument:async input=>(calls.push(input),{documentId:'x',chunks:1})},{scopeId:'p',timeoutMs:1000}).find(x=>x.name==='knowledge_document_upload');const out=await tool.execute(args,{signal:new AbortController().signal});assert.equal(out.ok,true);assert.equal(calls.length,1);assert.equal(calls[0].filename,args.filename);assert.deepEqual(calls[0].metadata,args.metadata);}});
test('knowledge tool names are public by default and legacy aliases are opt-in',()=>{
 const publicOnly=makeKnowledgeTools({}, {scopeId:'p',timeoutMs:1000}).map(tool=>tool.name);
 for(const name of ['knowledge_search','knowledge_document_upload','knowledge_document_list','knowledge_document_chunks','knowledge_document_reindex','knowledge_document_delete'])assert.ok(publicOnly.includes(name),name);
 assert.ok(!publicOnly.some(name=>name.startsWith('oc_')));
 const withLegacy=makeKnowledgeTools({}, {scopeId:'p',timeoutMs:1000,legacyToolAliases:true}).map(tool=>tool.name);
 for(const name of ['oc_knowledge_search','knowledge_document_upload','oc_document_list'])assert.ok(withLegacy.includes(name),name);
});
test('knowledge document deletion is scope-bound and clears indexed content',async t=>{const dir=mkdtempSync(path.join(tmpdir(),'agentos-knowledge-'));const provider={getDimensions:()=>3,embedDocuments:async texts=>texts.map(()=>[1,0,0]),embedQuery:async()=>[1,0,0]};const store=new LibKnowledgeStore({dbPath:path.join(dir,'knowledge.db'),provider});t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});let uploaded;try{uploaded=await store.uploadDocument({scopeId:'p',userId:'p',filename:'guide.md',mimeType:'text/markdown',content:'alpha project guide',metadata:{}});}catch(error){if(error?.code==='ERR_DLOPEN_FAILED'){t.skip('native better-sqlite3 belongs to the target Electron ABI; exercised by the Electron release gate');return}throw error}assert.equal((await store.listDocuments({scopeId:'p',userId:'p',limit:10})).documents.length,1);assert.equal((await store.deleteDocument({id:uploaded.documentId,scopeId:'other',userId:'other'})).deleted,false);assert.equal((await store.searchKnowledge({scopeId:'p',userId:'p',query:'alpha',limit:10,threshold:-1})).chunks.length,1);assert.equal((await store.deleteDocument({id:uploaded.documentId,scopeId:'p',userId:'p'})).deleted,true);assert.equal((await store.listDocuments({scopeId:'p',userId:'p',limit:10})).documents.length,0);assert.equal((await store.searchKnowledge({scopeId:'p',userId:'p',query:'alpha',limit:10,threshold:-1})).chunks.length,0);});
test('missing embedding credentials degrade uploads to a searchable lexical index and recover automatically',async t=>{
 const dir=mkdtempSync(path.join(tmpdir(),'agentos-knowledge-degraded-'));let available=false,queryCalls=0,documentCalls=0;
 const missing=()=>Object.assign(new Error('embedding key missing'),{code:'EMBEDDING_KEY_MISSING'});
 const provider={getModelName:()=> 'bge-m3',getDimensions:()=>3,embedDocuments:async texts=>{documentCalls++;if(!available)throw missing();return texts.map(()=>[1,0,0]);},embedQuery:async()=>{queryCalls++;if(!available)throw missing();return[1,0,0]}};
 const store=new LibKnowledgeStore({dbPath:path.join(dir,'knowledge.db'),provider});t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 let uploaded;try{uploaded=await store.uploadDocument({scopeId:'dsh-default',userId:'dsh-default',filename:'guide.md',mimeType:'text/markdown',content:'指南针查询接口使用文档，包含请求地址和参数说明。',metadata:{}});}catch(error){if(error?.code==='ERR_DLOPEN_FAILED'){t.skip('native better-sqlite3 belongs to the target Electron ABI; exercised by the Electron release gate');return}throw error}
 assert.equal(uploaded.semanticIndexed,false);assert.equal(uploaded.semanticPending,true);
 const lexical=await store.searchKnowledge({scopeId:'dsh-default',userId:'dsh-default',query:'指南针查询接口',searchMode:'hybrid',limit:5,threshold:.3});
 assert.equal(lexical.chunks[0]?.documentId,uploaded.documentId);assert.deepEqual(lexical.chunks[0]?.metadata.searchModes,['keyword']);
 available=true;
 const hybrid=await store.searchKnowledge({scopeId:'dsh-default',userId:'dsh-default',query:'如何使用查询服务',searchMode:'hybrid',limit:5,threshold:-1});
 assert.equal(hybrid.chunks[0]?.documentId,uploaded.documentId);assert.ok(hybrid.chunks[0]?.metadata.searchModes.includes('semantic'));
 const listed=(await store.listDocuments({scopeId:'dsh-default',userId:'dsh-default',limit:10})).documents[0];
 assert.equal(listed.semanticIndexed,true);assert.equal(listed.semanticPending,false);assert.ok(queryCalls>=2);assert.equal(documentCalls,2);
});
test('empty knowledge scopes skip embedding calls and expose document-owning scopes',async t=>{
 const dir=mkdtempSync(path.join(tmpdir(),'agentos-knowledge-scopes-'));let queryCalls=0;
 const provider={getModelName:()=> 'bge-m3',getDimensions:()=>3,embedDocuments:async texts=>texts.map(()=>[1,0,0]),embedQuery:async()=>{queryCalls++;return[1,0,0]}};
 const store=new LibKnowledgeStore({dbPath:path.join(dir,'knowledge.db'),provider});t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 try{await store.uploadDocument({scopeId:'local:default',userId:'local:default',filename:'legacy.md',mimeType:'text/markdown',content:'legacy knowledge',metadata:{}});}catch(error){if(error?.code==='ERR_DLOPEN_FAILED'){t.skip('native better-sqlite3 belongs to the target Electron ABI; exercised by the Electron release gate');return}throw error}
 queryCalls=0;assert.deepEqual((await store.searchKnowledge({scopeId:'local:empty',userId:'local:empty',query:'anything',searchMode:'hybrid'})).chunks,[]);assert.equal(queryCalls,0);
 assert.deepEqual(await store.listKnowledgeScopes(),[{id:'local:default',count:1,chunks:1}]);
});
test('parallel multi-scope searches coalesce identical query embeddings',async t=>{
 const dir=mkdtempSync(path.join(tmpdir(),'agentos-knowledge-query-cache-'));let queryCalls=0;
 const provider={getModelName:()=> 'bge-m3',getDimensions:()=>3,embedDocuments:async texts=>texts.map(()=>[1,0,0]),embedQuery:async()=>{queryCalls++;await new Promise(resolve=>setTimeout(resolve,10));return[1,0,0]}};
 const store=new LibKnowledgeStore({dbPath:path.join(dir,'knowledge.db'),provider});t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 try{for(const scopeId of ['local:one','dsh-default'])await store.uploadDocument({scopeId,userId:scopeId,filename:scopeId+'.md',mimeType:'text/markdown',content:'shared retrieval content',metadata:{}});}catch(error){if(error?.code==='ERR_DLOPEN_FAILED'){t.skip('native better-sqlite3 belongs to the target Electron ABI; exercised by the Electron release gate');return}throw error}
 queryCalls=0;await Promise.all(['local:one','dsh-default'].map(scopeId=>store.searchKnowledge({scopeId,userId:scopeId,query:'shared question',searchMode:'hybrid',limit:5,threshold:-1})));
 assert.equal(queryCalls,1);
});
test('sqlite-vec retries the matching unpacked Electron archive path',t=>{const dir=mkdtempSync(path.join(tmpdir(),'agentos-vec-asar-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const archivePath=path.join(dir,'app.asar','node_modules','sqlite-vec-windows-x64','vec0.dll'),unpackedPath=archivePath.replace('.asar'+path.sep,'.asar.unpacked'+path.sep);mkdirSync(path.dirname(unpackedPath),{recursive:true});writeFileSync(unpackedPath,'fixture');const calls=[];const db={loadExtension:value=>calls.push(value)},vec={getLoadablePath:()=>archivePath,load:()=>{throw new Error('asar DLL cannot load')}};loadSqliteVecExtension(db,vec);assert.deepEqual(calls,[unpackedPath]);});
