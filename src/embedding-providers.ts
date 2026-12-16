import {createRequire} from 'node:module'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {createGatewayEmbeddingProvider} from './gateway-embedding-provider.ts'
import {assertTrustedGatewayBase,isLoopbackGateway,buildOpenAiEmbeddingEndpoint} from './gateway-policy.js'

interface CredentialsSeam { resolve(ref:string):Promise<{value:string}|undefined> }
interface ProviderContext { credentials?:CredentialsSeam; get?(name:'credentials'):CredentialsSeam|undefined }
interface ProviderOptions { fetcher?:typeof fetch; transformersLoader?:()=>Promise<any> }
export async function loadTransformersRuntime(){
 const require=createRequire(import.meta.url)
 const transformersEntry=require.resolve('@huggingface/transformers')
 const transformersRequire=createRequire(transformersEntry)
 const safeOrt=require('onnxruntime-node')
 const nestedOrt=transformersRequire.resolve('onnxruntime-node')
 if(nestedOrt!==require.resolve('onnxruntime-node'))require.cache[nestedOrt]={exports:safeOrt} as any
 const resources=(process as any).resourcesPath
 if(typeof resources==='string'&&resources){
  const bundledSharp=join(resources,'app.asar','dsh','node_modules','sharp')
  if(existsSync(bundledSharp)){
   const hostSharp=require(bundledSharp)
   const profileSharp=transformersRequire.resolve('sharp')
   require.cache[profileSharp]={exports:hostSharp} as any
  }
 }
 return require('@huggingface/transformers')
}
const RETRY=new Set([408,425,429,500,502,503,504])
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms))
const endpoint=buildOpenAiEmbeddingEndpoint
function unavailable(mode:string,code:string,message:string){
 let lastError={code,message}
 return{
  getModelName:()=>mode,getDimensions:()=>undefined,isConfigured:async()=>false,
  describe:async()=>({mode,configured:false,dimensions:null,lastError}),
  embedQuery:async()=>{throw Object.assign(new Error(message),{code})},
  embedDocuments:async()=>{throw Object.assign(new Error(message),{code})},
  markAvailable(){lastError=undefined as any},
 }
}

function createOpenAiProvider(ctx:ProviderContext,config:any,options:ProviderOptions={}){
 const fetcher=options.fetcher??fetch;let dimensions:number|undefined,lastError:any;const queryCache=new Map<string,number[]>();
 const readKey=async()=>{const credentials=ctx.credentials??ctx.get?.('credentials');return credentials!==undefined?(await credentials.resolve(config.apiKeyEnv))?.value:process.env[config.apiKeyEnv]}
 const base=()=>assertTrustedGatewayBase(config.embeddingBaseUrl,process.env,{allowRemote:config.allowRemoteModels===true,allowLocal:true})
 async function embedBatch(texts:string[]){
  const url=endpoint(base()),key=await readKey(),local=isLoopbackGateway(config.embeddingBaseUrl)
  if(!local&&(!key||!key.length))throw Object.assign(new Error('未配置模型网关密钥'),{code:'EMBEDDING_KEY_MISSING'})
  let response:Response|undefined
  for(let attempt=1;attempt<=3;attempt++){
   try{
    response=await fetcher(url,{method:'POST',headers:{'Content-Type':'application/json',...(key?{Authorization:'Bearer '+key}:{})},body:JSON.stringify({model:config.embeddingModel,input:texts}),signal:AbortSignal.timeout(config.embeddingTimeoutMs??15000),redirect:'error'})
    if(response.ok)break
    if(!RETRY.has(response.status)||attempt===3)throw Object.assign(new Error('embedding 网关异常（HTTP '+response.status+'）'),{code:'EMBEDDING_UPSTREAM'})
   }catch(error:any){if(attempt===3)throw error}
   await sleep(150*attempt)
  }
  if(!response?.ok)throw Object.assign(new Error('embedding 网关暂时无法连接'),{code:'EMBEDDING_UPSTREAM'})
  const data=await response.json() as {data?:{embedding:number[];index?:number}[]}
  if(!Array.isArray(data.data))throw Object.assign(new Error('embedding 响应格式无效'),{code:'EMBEDDING_UPSTREAM'})
  const rows=data.data.slice().sort((a,b)=>(a.index??0)-(b.index??0)).map(row=>row.embedding)
  if(rows.length!==texts.length||rows.some(row=>!Array.isArray(row)||!row.length||row.length>4096||row.some(x=>typeof x!=='number'||!Number.isFinite(x))))throw Object.assign(new Error('embedding 维度或内容无效'),{code:'EMBEDDING_UPSTREAM'})
  dimensions=rows[0]?.length??dimensions;lastError=undefined;return rows
 }
 return{
  getModelName:()=>config.embeddingModel,getDimensions:()=>dimensions,
  isConfigured:async()=>{try{base();const key=await readKey();return isLoopbackGateway(config.embeddingBaseUrl)||!!key?.length}catch{return false}},
  describe:async()=>({mode:'openai',model:config.embeddingModel,baseUrl:config.embeddingBaseUrl,configured:await (async()=>{try{base();const key=await readKey();return isLoopbackGateway(config.embeddingBaseUrl)||!!key?.length}catch{return false}})(),dimensions:dimensions??null,lastError}),
  embedQuery:async(text:string)=>{const key=String(text).normalize('NFKC').toLocaleLowerCase().trim();const cached=queryCache.get(key);if(cached)return cached;const value=(await embedBatch([String(text).slice(0,2000)]))[0];if(queryCache.size>=256)queryCache.delete(queryCache.keys().next().value!);queryCache.set(key,value);return value;},
  embedDocuments:async(texts:string[])=>{const out:number[][]=[];for(let i=0;i<texts.length;i+=Math.max(1,config.embeddingBatchSize??10)){try{out.push(...await embedBatch(texts.slice(i,i+Math.max(1,config.embeddingBatchSize??10)).map(x=>String(x).slice(0,8000))))}catch(error){lastError=error;throw error}}return out},
 }
}

function createLocalProvider(config:any,options:ProviderOptions={}){
 let pipePromise:Promise<any>|undefined,dimensions:number|undefined,lastError:any;const queryCache=new Map<string,number[]>();
 const model=config.localEmbeddingModel||'Xenova/multilingual-e5-small'
 const loader=options.transformersLoader??loadTransformersRuntime
 const getPipe=()=>pipePromise??=(async()=>{
  try{
   const lib=await loader();const env=lib.env
   if(env){env.allowRemoteModels=config.allowModelDownloads===true;env.allowLocalModels=true;if(config.localEmbeddingCacheDir)env.cacheDir=config.localEmbeddingCacheDir;if(config.localEmbeddingModelPath)env.localModelPath=config.localEmbeddingModelPath}
   return await lib.pipeline('feature-extraction',model,{dtype:config.localEmbeddingDtype??'int8'})
  }catch(error:any){lastError={code:'LOCAL_EMBEDDING_UNAVAILABLE',message:'本地嵌入不可用：请安装 @huggingface/transformers，并按需允许模型下载。',cause:error?.message};pipePromise=undefined;throw error}
 })()
 async function embed(texts:string[],query:boolean){
  const pipe=await getPipe(),out:number[][]=[]
  for(let i=0;i<texts.length;i+=Math.max(1,config.embeddingBatchSize??10)){
   const batch=texts.slice(i,i+Math.max(1,config.embeddingBatchSize??10)).map(text=>(query?'query: ':'passage: ')+String(text).slice(0,2000))
   const tensor=await pipe(batch,{padding:true,truncation:true,pooling:'mean',normalize:true})
   const rows=tensor.tolist() as number[][]
   if(rows.length!==batch.length||rows.some(row=>!Array.isArray(row)||!row.length))throw Object.assign(new Error('本地嵌入输出无效'),{code:'LOCAL_EMBEDDING_UNAVAILABLE'})
   out.push(...rows)
  }
  dimensions=out[0]?.length??dimensions;lastError=undefined;return out
 }
 return{
  isLocal:true,
  getModelName:()=> 'local:'+model,getDimensions:()=>dimensions,
  isConfigured:async()=>{try{await loader();return true}catch{return false}},
  describe:async()=>({mode:'local',model,configured:await (async()=>{try{await loader();return true}catch{return false}})(),dimensions:dimensions??null,downloadAllowed:config.allowModelDownloads===true,lastError}),
  embedQuery:async(text:string)=>{const key=String(text).normalize('NFKC').toLocaleLowerCase().trim();const cached=queryCache.get(key);if(cached)return cached;const value=(await embed([text],true))[0];if(queryCache.size>=256)queryCache.delete(queryCache.keys().next().value!);queryCache.set(key,value);return value;},
  embedDocuments:async(texts:string[])=>embed(texts,false),
  dispose:async()=>{const pipe=pipePromise?await pipePromise.catch(()=>undefined):undefined;pipePromise=undefined;queryCache.clear();if(pipe&&typeof pipe.dispose==='function')await pipe.dispose()},
 }
}

export function createEmbeddingProvider(ctx:ProviderContext,config:any,options:ProviderOptions={}){
 let delegate:any,key='';const delegates=new Set<any>()
 const create=(snapshot:any)=>{
  const mode=['auto','local','openai','gateway','off'].includes(snapshot.embeddingProvider)?snapshot.embeddingProvider:'auto'
  if(mode==='off')return unavailable('off','EMBEDDING_DISABLED','语义嵌入已关闭；BM25 与图检索仍可用。')
  if(mode==='local'||(mode==='auto'&&!snapshot.embeddingBaseUrl))return createLocalProvider(snapshot,options)
  if(mode==='openai')return createOpenAiProvider(ctx,snapshot,options)
  if(mode==='gateway'||mode==='auto')return createGatewayEmbeddingProvider(ctx,snapshot,{fetcher:options.fetcher})
  return unavailable(mode,'EMBEDDING_DISABLED','未知嵌入提供器。')
 }
 const current=()=>{
  const signature=JSON.stringify([config.embeddingProvider,config.embeddingBaseUrl,config.embeddingModel,config.localEmbeddingModel,config.localEmbeddingCacheDir,config.localEmbeddingModelPath,config.localEmbeddingDtype,config.allowRemoteModels,config.allowModelDownloads,config.apiKeyEnv,config.embeddingBatchSize,config.embeddingTimeoutMs])
  if(signature!==key){delegate=create({...config});delegates.add(delegate);key=signature}
  return delegate
 }
 return{
  get isLocal(){return current().isLocal===true},
  getModelName:()=>current().getModelName(),
  getDimensions:()=>current().getDimensions(),
  isConfigured:async()=>current().isConfigured(),
  describe:async()=>current().describe(),
  pin:()=>current(),
  embedQuery:async(text:string)=>current().embedQuery(text),
  embedDocuments:async(texts:string[])=>current().embedDocuments(texts),
  dispose:async()=>{for(const item of delegates)await item.dispose?.();delegates.clear()},
 }
}
export type AgentosEmbeddingProvider=ReturnType<typeof createEmbeddingProvider>
