import test from 'node:test'
import assert from 'node:assert/strict'
import {createEmbeddingProvider} from '../src/embedding-providers.ts'
import {assertTrustedGatewayBase} from '../src/gateway-policy.js'
import {resolveConfig} from '../src/config.js'
import {verifyDraftKey} from '../src/verify-key.ts'

const base={
 apiKeyEnv:'TEST_EMBEDDING_KEY',embeddingModel:'text-embedding-3-small',embeddingBaseUrl:'https://models.example.com',
 embeddingBatchSize:10,embeddingTimeoutMs:1000,allowRemoteModels:true,localEmbeddingModel:'Xenova/test-e5',allowModelDownloads:false,
}
const response=rows=>new Response(JSON.stringify({data:rows.map((embedding,index)=>({embedding,index}))}),{status:200,headers:{'Content-Type':'application/json'}})

test('OpenAI provider uses the standard endpoint, resolves credentials per call and preserves input order',async()=>{
 process.env.TEST_EMBEDDING_KEY='secret'
 const calls=[]
 const provider=createEmbeddingProvider({}, {...base,embeddingProvider:'openai'}, {fetcher:async(url,init)=>{calls.push({url:String(url),init});return response(calls.length===1?[[0,1]]:[[0,1],[1,0]])}})
 assert.deepEqual(await provider.embedQuery('hello'),[0,1])
 assert.equal(calls[0].url,'https://models.example.com/v1/embeddings')
 assert.equal(calls[0].init.headers.Authorization,'Bearer secret')
 assert.equal(calls[0].init.redirect,'error')
 assert.deepEqual(await provider.embedDocuments(['first','second']),[[0,1],[1,0]])
 assert.deepEqual((await provider.describe()).dimensions,2)
})

test('OpenAI provider accepts a base ending in /v1 and loopback servers without a key',async()=>{
 delete process.env.TEST_EMBEDDING_KEY
 let call
 const provider=createEmbeddingProvider({}, {...base,embeddingProvider:'openai',embeddingBaseUrl:'http://127.0.0.1:11434/v1',allowRemoteModels:false}, {fetcher:async(url,init)=>{call={url:String(url),init};return response([[.5,.5]])}})
 assert.deepEqual(await provider.embedQuery('local'),[.5,.5])
 assert.equal(call.url,'http://127.0.0.1:11434/v1/embeddings')
 assert.equal(call.init.headers.Authorization,undefined)
})

test('remote HTTPS requires explicit consent and non-loopback plain HTTP is always refused',()=>{
 assert.equal(assertTrustedGatewayBase('https://models.example.com',process.env,{allowRemote:true}),'https://models.example.com')
 assert.throws(()=>assertTrustedGatewayBase('https://models.example.com',{}, {allowRemote:false}),{code:'UNTRUSTED_GATEWAY'})
 assert.throws(()=>assertTrustedGatewayBase('http://models.example.com',{}, {allowRemote:true,allowLocal:true}),{code:'UNTRUSTED_GATEWAY'})
})

test('local provider is offline by default and uses E5 query/passage prefixes',async()=>{
 const inputs=[];let env
 const loader=async()=>({env:(env={allowRemoteModels:true}),pipeline:async(name,model,options)=>{
  assert.equal(name,'feature-extraction');assert.equal(model,'Xenova/test-e5');assert.equal(options.dtype,'int8')
  return async(texts)=>{inputs.push(texts);return{tolist:()=>texts.map(()=>[.25,.75])}}
 }})
 const provider=createEmbeddingProvider({}, {...base,embeddingProvider:'local',embeddingBaseUrl:'',allowModelDownloads:false}, {transformersLoader:loader})
 assert.deepEqual(await provider.embedQuery('query text'),[.25,.75])
 assert.deepEqual(await provider.embedDocuments(['doc text']),[[.25,.75]])
 assert.equal(inputs[0][0],'query: query text');assert.equal(inputs[1][0],'passage: doc text')
 assert.equal(env.allowRemoteModels,false)
 assert.equal(provider.getModelName(),'local:Xenova/test-e5')
})

test('auto chooses local without a gateway and off keeps lexical fallback available',async()=>{
 const local=createEmbeddingProvider({}, {...base,embeddingProvider:'auto',embeddingBaseUrl:''}, {transformersLoader:async()=>{throw new Error('not installed')}})
 assert.equal(await local.isConfigured(),false)
 const off=createEmbeddingProvider({}, {...base,embeddingProvider:'off'})
 assert.equal(await off.isConfigured(),false)
 await assert.rejects(off.embedQuery('x'),{code:'EMBEDDING_DISABLED'})
})

test('provider and recall budgets resolve with bounded values',()=>{
 const config=resolveConfig({embeddingProvider:'openai',allowRemoteModels:true,allowModelDownloads:true,recallTokenBudget:99999,recallItemMaxChars:1})
 assert.equal(config.embeddingProvider,'openai');assert.equal(config.allowRemoteModels,true);assert.equal(config.allowModelDownloads,true)
 assert.equal(config.recallTokenBudget,8000);assert.equal(config.recallItemMaxChars,100)
 const invalid=resolveConfig({embeddingProvider:'not-real'})
 assert.equal(invalid.embeddingProvider,'auto')
})

test('provider lifecycle disables remote calls immediately after off',async()=>{
 let calls=0
 const config={...base,embeddingProvider:'openai'}
 const provider=createEmbeddingProvider({credentials:{resolve:async()=>({value:'synthetic'})}},config,{fetcher:async()=>{calls++;return response([[1,0]])}})
 await provider.embedQuery('first')
 config.embeddingProvider='off'
 await assert.rejects(provider.embedQuery('second'),{code:'EMBEDDING_DISABLED'})
 assert.equal(calls,1)
})

test('local provider recreates pipeline and cache when model or cache changes',async()=>{
 const models=[],environments=[]
 const loader=async()=>{
  const env={};environments.push(env)
  return {
   env,
   pipeline:async(name,model)=>{
    models.push(model)
    return async()=>({tolist:()=>[[.1,.2]]})
   },
  };
 };
 const config={...base,embeddingProvider:'local',embeddingBaseUrl:'',localEmbeddingModel:'Xenova/model-a',localEmbeddingCacheDir:'/virtual/cache-a'}
 const provider=createEmbeddingProvider({},config,{transformersLoader:loader})
 await provider.embedQuery('one')
 config.localEmbeddingModel='Xenova/model-b';config.localEmbeddingCacheDir='/virtual/cache-b'
 await provider.embedQuery('two')
 assert.deepEqual(models,['Xenova/model-a','Xenova/model-b'])
 assert.equal(provider.getModelName(),'local:Xenova/model-b')
})

test('verify-key accepts a complete OpenAI embeddings endpoint without duplication',async()=>{
 const urls=[]
 const result=await verifyDraftKey({apiKey:'synthetic'}, {...base,embeddingProvider:'openai',embeddingBaseUrl:'https://models.example.com/v1/embeddings'}, async url=>{urls.push(String(url));return response([[1,0]])})
 assert.equal(result.ok,true)
 assert.deepEqual(urls,['https://models.example.com/v1/embeddings'])
})

test('query embedding cache avoids duplicate remote calls',async()=>{
 process.env.TEST_EMBEDDING_KEY='secret'
 let calls=0
 const provider=createEmbeddingProvider({}, {...base,embeddingProvider:'openai'}, {fetcher:async()=>{calls++;return response([[1,0]])}})
 const first=await provider.embedQuery('same query')
 const second=await provider.embedQuery('same query')
 assert.deepEqual(first,second)
 assert.equal(calls,1)
})

test('local provider dispose releases the Transformers pipeline and cache',async()=>{
 let disposed=0
 const pipeline=async()=>({tolist:()=>[[.1,.2]]})
 pipeline.dispose=async()=>{disposed++}
 const provider=createEmbeddingProvider({}, {...base,embeddingProvider:'local',embeddingBaseUrl:''}, {transformersLoader:async()=>({env:{},pipeline:async()=>pipeline})})
 await provider.embedQuery('one')
 await provider.dispose()
 assert.equal(disposed,1)
})

test('local provider wires localEmbeddingModelPath and cacheDir into transformers env for offline use',async()=>{
 const env={}
 const pipe=async(texts)=>({tolist:()=>texts.map(()=>[.1,.2])})
 const provider=createEmbeddingProvider({}, {...base,embeddingProvider:'local',embeddingBaseUrl:'',localEmbeddingModelPath:'/models/e5',localEmbeddingCacheDir:'/cache/e5',allowModelDownloads:false}, {transformersLoader:async()=>({env,pipeline:async()=>pipe})})
 await provider.embedQuery('hello')
 assert.equal(env.localModelPath,'/models/e5')
 assert.equal(env.cacheDir,'/cache/e5')
 assert.equal(env.allowRemoteModels,false)
 assert.equal(env.allowLocalModels,true)
})

test('resolveConfig resolves localEmbeddingModelPath from environment',async()=>{
 process.env.AGENTOS_CONTEXT_LOCAL_EMBEDDING_MODEL_PATH='/env/models/e5'
 try {
  const resolved=resolveConfig({})
  assert.equal(resolved.localEmbeddingModelPath,'/env/models/e5')
 } finally { delete process.env.AGENTOS_CONTEXT_LOCAL_EMBEDDING_MODEL_PATH }
})
