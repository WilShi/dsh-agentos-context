import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {LibKnowledgeStore} from '../src/knowledge-store.js'

test('built-in SQLite fallback uploads, searches and deletes documents without better-sqlite3 ABI',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'agentos-native-fallback-'))
 const store=new LibKnowledgeStore({dbPath:path.join(dir,'knowledge.db'),forceBuiltin:true})
 t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true})})
 const uploaded=await store.uploadDocument({scopeId:'local:test',userId:'local:test',filename:'note.txt',mimeType:'text/plain',content:'本地原生回退知识库测试文档。',metadata:{}})
 assert.equal(uploaded.chunks,1)
 const found=await store.searchKnowledge({scopeId:'local:test',userId:'local:test',query:'回退',limit:3})
 assert.equal(found.chunks.length,1)
 const deleted=await store.deleteDocument({scopeId:'local:test',userId:'local:test',id:uploaded.documentId})
 assert.equal(deleted.deleted,true)
})
