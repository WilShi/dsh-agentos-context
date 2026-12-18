/** One authority for the new UI, compatibility tools and recall. Legacy reads never migrate data. */
import {prepareKnowledgeDocument} from '../document-parser.js';
import {evaluateContentForMemory,evaluateMetadataForMemory} from './content-trust.ts';
import {containsSecret} from '../secrets.js';
import {withGraphCommunities} from './communities.js';
import {createRetriever,temporalActive,fuseRankings} from './retrieval.js';
import {generateAbstract,generateOverview} from './context-layers.js';
import {deriveMentalModels} from './mental-models.js';
import {rerank} from './reranker.js';
import {planQuery} from './query-planner.js';
import {mergeEvidence} from './evidence-merger.js';
import {memoryState} from './lifecycle.js';
import {exportMemoriesJsonl,parseMemoryImport,planImport} from './portability.js';
import {isLowValueMemoryText} from '../fallback-extractor.js';
import {GLOBAL_SCOPE_ID,createEntityScope,resolveContextIdentity,resolveContextScope,scopeKind} from './scope.js';
const KINDS=new Set(['fact','decision','preference','constraint','outcome','plan','note']);
const TRUST_METADATA_KEYS=new Set(['actorRole','sourceActorRole','authorityKind','confirmed','epistemic','lifecycle','scopeId','sourceId','policyRevision']);
const LEGACY_PAGE_SIZE=500;
const LEGACY_SCOPE_SCAN_LIMIT=100000;
// The graph workbench is designed for a complete workspace-scale projection.
// Keep a hard safety bound, but do not silently collapse a normal 1k-memory
// workspace to the former 200-node transport cap.
const GRAPH_LIMIT=2000;
const DOCUMENT_LIST_LIMIT=200;
const LEGACY_SEARCH_SCAN_LIMIT=5000;
const LEGACY_APP_SCOPE_BASENAMES=new Set(['dsh desktop']);
const fail=(code,message)=>Object.assign(new Error(message),{code});
const throwIfAborted=opts=>{if(opts?.signal?.aborted)throw fail('ABORTED','操作已取消');};
const MAX_SCOPE_ID_LENGTH=256; // keep in sync with validation.js identifier()
export function safeScope(value){if(typeof value!=='string'||!value.trim()||value.length>MAX_SCOPE_ID_LENGTH||value.includes('\0'))throw fail('INVALID_INPUT','请选择有效的记忆范围');return value.trim();}
export function cleanMetadata(value,depth=0){
 if(value===undefined||value===null)return {};
 if(depth>8)throw fail('INVALID_INPUT','元数据层级过深');
 if(Array.isArray(value)){if(value.length>1000)throw fail('INVALID_INPUT','元数据过大');return value.map(x=>typeof x==='object'&&x!==null?cleanMetadata(x,depth+1):x);}
 if(typeof value!=='object')throw fail('INVALID_INPUT','元数据必须是对象');
 const out={};const entries=Object.entries(value);if(entries.length>200)throw fail('INVALID_INPUT','元数据字段过多');
 for(const [key,v]of entries){
  if(['__proto__','prototype','constructor'].includes(key)||TRUST_METADATA_KEYS.has(key))continue;
  if(typeof v==='string')out[key]=v.slice(0,32768);
  else if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))out[key]=v;
  else if(v&&typeof v==='object')out[key]=cleanMetadata(v,depth+1);
 }
 return out;
}
export function scopeOf(row){return row?.userId||row?.scopeId||row?.metadata?.scopeId||'legacy:unknown';}
function withoutTransportFields(input){const {sessionId:_sessionId,...rest}=input;return rest;}
function normalizedScopePath(scopeId){return typeof scopeId==='string'&&scopeId.startsWith('local:')?scopeId.slice(6).replace(/[\\/]+$/u,''):'';}
function isLegacyApplicationScope(scopeId,candidates=[]){
 if(scopeId==='local:default')return true;
 if(candidates.includes(scopeId))return true;
 const path=normalizedScopePath(scopeId);if(!path)return false;
 const basename=path.split(/[\\/]/u).at(-1)?.toLocaleLowerCase();
 return LEGACY_APP_SCOPE_BASENAMES.has(basename)||/[\\/]windows[\\/]system32$/iu.test(path);
}
function legacyMemory(row){
 const scopeId=scopeOf(row),metadata=cleanMetadata(row.metadata??{}),sourceText=typeof metadata.sourceText==='string'?metadata.sourceText:row.content;
 return {id:row.id,revision:1,scopeId,content:row.content,kind:KINDS.has(metadata.category)?metadata.category:'note',layer:'semantic',importance:.5,expiresAt:null,promotedFrom:null,lifecycle:'active',epistemic:'unverified',sourceId:'legacy-source:'+row.id,source:{id:'legacy-source:'+row.id,scopeId,content:sourceText,kind:'legacy',actorRole:'unknown',complete:false,recordedAt:row.timestamp??null,lineageId:'legacy:'+row.id},recordedAt:row.timestamp??null,timestamp:row.timestamp??null,validFrom:null,validTo:null,metadata,legacy:true};
}
const temporal=x=>x?.knownAt!==undefined||x?.validAt!==undefined;
const limitOf=x=>Number.isSafeInteger(x)&&x>0?Math.min(x,500):100;
function active(row,at=Date.now(),includeDisputed=false,includeHistorical=false){return temporalActive(row,at,includeDisputed,includeHistorical);}
function inQueryTime(row,range){if(!range)return true;const hasValidity=Number.isFinite(row.validFrom)||Number.isFinite(row.validTo);if(!hasValidity)return true;const from=Number.isFinite(row.validFrom)?row.validFrom:-Infinity;const to=Number.isFinite(row.validTo)?row.validTo:Infinity;if(Number.isFinite(range.to)&&from>=range.to)return false;if(Number.isFinite(range.from)&&to<range.from)return false;return true;}
function sessionDiversify(rows,plan){const cap=plan.multiHop?3:2,groups=new Map(),ungrouped=[];for(const row of rows){const key=row.metadata?.locomoSessionId??row.metadata?.conversationId??row.metadata?.sessionId;if(!key){ungrouped.push(row);continue;}const group=groups.get(key)??[];group.push(row);groups.set(key,group);}const score=row=>Number(row.metadata?.rankScore??row.score??0);const selected=[];for(const group of groups.values()){group.sort((a,b)=>score(b)-score(a)||String(a.id).localeCompare(String(b.id)));selected.push(...group.slice(0,cap));}selected.push(...ungrouped);selected.sort((a,b)=>score(b)-score(a)||String(a.id).localeCompare(String(b.id)));return selected;}
function warnKnowledge(operation,error){
 const code=typeof error?.code==='string'?error.code:'UNKNOWN';
 if(code==='BACKEND_DISPOSED')return;
 const message=typeof error?.message==='string'?error.message:String(error);
 console.warn(`[agentos-context] knowledge ${operation} failed (${code}): ${message}`);
}
function layerOf(row){return row?.layer??'semantic';}
function lexicalLegacyScore(query,content){
 const q=String(query??'').normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu,' ').trim(),text=String(content??'').normalize('NFKC').toLocaleLowerCase();
 if(!q||!text)return 0;if(text.includes(q))return .8;
 const terms=new Set(q.split(/[^\p{L}\p{N}]+/u).filter(term=>term.length>=2&&term.length<=32));
 for(const run of q.match(/[\p{Script=Han}]{2,}/gu)??[])for(let index=0;index<run.length-1;index++)terms.add(run.slice(index,index+2));
 if(!terms.size)return 0;let matches=0;for(const term of terms)if(text.includes(term))matches++;
 return matches?Math.min(.79,.35+.45*matches/terms.size):0;
}
const MEMORY_STOP_WORDS=new Set(['a','an','and','are','as','at','be','been','being','by','can','could','did','do','does','for','from','had','has','have','how','if','in','into','is','it','its','may','might','of','on','or','should','that','the','their','them','there','these','they','this','those','to','was','were','what','when','where','which','who','why','will','with','would']);
function lexicalTerms(query){
 const normalized=String(query??'').normalize('NFKC').toLocaleLowerCase();
 const terms=new Set();
 for(const term of normalized.split(/[^\p{L}\p{N}]+/u)){
  if(term.length<2||term.length>64||MEMORY_STOP_WORDS.has(term))continue;
  terms.add(term);
  if(/^[a-z]+ies$/u.test(term)&&term.length>4)terms.add(term.slice(0,-3)+'y');
  else if(/^[a-z]+s$/u.test(term)&&term.length>3&&!term.endsWith('ss'))terms.add(term.slice(0,-1));
 }
 for(const run of normalized.match(/[\p{Script=Han}]{2,}/gu)??[]){
  if(run.length<=16)terms.add(run);
  for(let index=0;index<run.length-1;index++)terms.add(run.slice(index,index+2));
 }
 return [...terms].sort((a,b)=>b.length-a.length).slice(0,24);
}
function coverageQuery(query){
 const normalized=String(query??'').normalize('NFKC').toLocaleLowerCase();
 return /(?:有哪些|哪些|多少|全部|所有|列出|分别|几个|几次)/u.test(normalized)||/\b(?:how many|how often|list all|which|what (?:books?|items?|instruments?|activities|events?|places?|types?|kinds?|ways?|fields?|changes|symbols?|artists?|bands?|pets?|names?|subjects?|things?)|what kind|what type|where has)\b/u.test(normalized);
}
function semanticQueries(query){
 const raw=String(query??'').trim(),coverageFocused=raw.normalize('NFKC').toLocaleLowerCase().replace(/(?:请问|请帮我|帮我|告诉我|有哪些|哪些|多少|全部|所有|列出|分别|几个|几次)/gu,' ').replace(/[?？!！,，。；;：:]+/gu,' ').replace(/\s+/gu,' ').trim();
 const focused=/\p{Script=Han}/u.test(coverageFocused)?coverageFocused:lexicalTerms(coverageFocused||raw).slice(0,12).join(' ');
 if(!coverageQuery(raw)||!focused||focused===raw.toLocaleLowerCase()||focused.length<4)return[raw];
 return[raw,focused];
}
function retrievalGroup(row){
 const metadata=row?.metadata??{};
 const group=metadata.sessionId??metadata.session??metadata.date;
 return group===undefined||group===null||group===''?`memory:${row.id}`:`session:${String(group)}`;
}
function diversifyMemoryResults(rows,limit,query){
 if(!coverageQuery(query)||rows.length<=limit)return rows.slice(0,limit);
 const groups=new Map();
 for(const row of rows){const key=retrievalGroup(row),group=groups.get(key)??[];group.push(row);groups.set(key,group);}
 if(groups.size>=rows.length*.8)return rows.slice(0,limit);
 const result=[];
 for(let depth=0;result.length<limit;depth++){
  let added=false;
  for(const group of groups.values())if(group[depth]){result.push(group[depth]);added=true;if(result.length>=limit)break;}
  if(!added)break;
 }
 return result;
}
function usableInSession(row,sessionId){
 if(layerOf(row)!=='working')return true;
 if(typeof row?.scopeId==='string'&&row.scopeId.startsWith('run:'))return typeof sessionId==='string'&&row.scopeId===createEntityScope('run',sessionId);
 if(row?.metadata?.sessionOnly===true)return typeof sessionId==='string'&&row.metadata?.sessionId===sessionId;
 return true;
}
function rankOf(row,retrievalScore,modes){
 const layerBoost={working:.08,episodic:.05,semantic:.03,procedural:.06}[layerOf(row)]??.03;
 const importance=typeof row?.importance==='number'?Math.max(0,Math.min(1,row.importance)):.5;
 const age=typeof row?.recordedAt==='number'?Math.max(0,Date.now()-row.recordedAt):Number.POSITIVE_INFINITY;
 const recency=Math.max(0,1-age/(1000*60*60*24*90));
 const fusionBonus=Math.min(.1,Math.max(0,modes.size-1)*.04);
 return Math.min(1.25,retrievalScore+fusionBonus+importance*.08+recency*.03+layerBoost);
}
function graphLabel(value){const flat=String(value??'').replace(/\s+/g,' ').trim();return flat.length>48?flat.slice(0,47)+'…':flat;}
/** Slice a full projection to the requested window while keeping full totals. */
function windowGraph(graph,limit){
 const nodes=graph.nodes.slice(0,limit),ids=new Set(nodes.map(node=>node.id));
 const edges=graph.edges.filter(edge=>ids.has(edge.source)&&ids.has(edge.target));
 return{nodes,edges,stats:{...graph.stats,nodeCount:nodes.length,edgeCount:edges.length,totalNodeCount:graph.nodes.length,totalEdgeCount:graph.edges.length,truncated:!!graph.stats?.truncated||graph.nodes.length>nodes.length}};
}
function graphSubset(graph,rootId,depth,limit){
 if(!rootId)return graph;
 const nodes=new Map(graph.nodes.map(node=>[node.id,node]));if(!nodes.has(rootId))return{nodes:[],edges:[],stats:{...graph.stats,nodeCount:0,edgeCount:0,totalNodeCount:0,totalEdgeCount:0,truncated:false}};
 const adjacency=new Map();for(const edge of graph.edges){if(!nodes.has(edge.source)||!nodes.has(edge.target))continue;for(const [a,b] of [[edge.source,edge.target],[edge.target,edge.source]]){const set=adjacency.get(a)??new Set();set.add(b);adjacency.set(a,set);}}
 // Expand to the hard bound so totals describe the whole reachable component;
 // the returned window is still limited to `limit` below.
 const cap=GRAPH_LIMIT,selected=new Set([rootId]),order=[rootId],queue=[[rootId,0]];let limitHit=false;
 while(queue.length){const [id,d]=queue.shift();if(d>=depth)continue;for(const next of adjacency.get(id)??[]){if(selected.has(next))continue;if(selected.size>=cap){limitHit=true;continue;}selected.add(next);order.push(next);queue.push([next,d+1]);}}
 const reachable=order.map(id=>nodes.get(id)).filter(Boolean);
 // Root first, then nearest: a limited window of a rooted query must still
 // contain the root (and its closest neighbourhood).
 const keptNodes=reachable.slice(0,limit),ids=new Set(keptNodes.map(node=>node.id));
 const edges=graph.edges.filter(edge=>ids.has(edge.source)&&ids.has(edge.target));
 const totalEdges=graph.edges.filter(edge=>selected.has(edge.source)&&selected.has(edge.target)).length;
 return{nodes:keptNodes,edges,stats:{...graph.stats,nodeCount:keptNodes.length,edgeCount:edges.length,totalNodeCount:reachable.length,totalEdgeCount:totalEdges,truncated:!!graph.stats?.truncated||limitHit||reachable.length>keptNodes.length}};
}
export function createContextService({store,legacy,config={},defaultScope=()=>config.scopeId||'local:'+process.cwd(),sessions,vectorIndex,observability,localWriter}){
 let legacyWarning=null,legacyScanWarning=null;
 // Backwards-compatible diagnostics: the legacy plain `warnings` strings stay
 // for older clients, while `warningDetails` carries a stable code (+ optional
 // params) so localized clients can render the same condition in their locale
 // instead of echoing Chinese host text.
 const warningDetails=new Map();
 const setWarningDetail=(code,message,params)=>{warningDetails.set(code,{code,message,...(params===undefined?{}:{params})});};
 const clearWarningDetail=code=>{warningDetails.delete(code);};
 function scope(input){const value=safeScope(input?.scopeId||defaultScope());if(config.scopeId&&value!==config.scopeId)throw fail('NOT_FOUND','没有可访问的记录');return value;}
 // Expiry maintenance is a write; throttle it so read paths (list/search/graph)
 // do not open a write transaction on every call (HOST-REVIEW M10).
 const MAINTAIN_INTERVAL_MS=60_000,lastMaintained=new Map(),retrievalCache=new Map();
 const invalidateRetrieval=scopeId=>{retrievalCache.delete(scopeId);};
 const updateRetrieval=(scopeId,row)=>{if(row?.lifecycle!=='active'){removeRetrieval(scopeId,row.id,row.revision);return;}const cached=retrievalCache.get(scopeId);if(!cached||typeof cached.upsert!=='function')return;const version=store.getScopeVersion?.(scopeId);if(version!==undefined&&cached.scopeVersion!==undefined&&version>cached.scopeVersion+1){retrievalCache.delete(scopeId);return;}cached.upsert(row);if(version!==undefined)cached.scopeVersion=version;};
 const removeRetrieval=(scopeId,id,revision)=>{const cached=retrievalCache.get(scopeId);if(!cached||typeof cached.remove!=='function')return;const version=store.getScopeVersion?.(scopeId);if(version!==undefined&&cached.scopeVersion!==undefined&&version>cached.scopeVersion+1){retrievalCache.delete(scopeId);return;}cached.remove(id,{scopeId,revision});if(version!==undefined)cached.scopeVersion=version;};
 function retrievalDocuments(scopeId,includeHistorical=false){
  if(typeof store.listMemoriesForExport==='function'){
   const rows=[];let afterRecordedAt,afterId;
   for(;;){
    const page=store.listMemoriesForExport({scopeId,limit:500,...(afterRecordedAt!==undefined?{afterRecordedAt,afterId}:{})});
    for(const row of page)if(row.lifecycle==='active'||(includeHistorical&&row.lifecycle==='retired'))rows.push(row);
    if(page.length<500)break;
    const last=page[page.length-1];
    if(last.recordedAt===afterRecordedAt&&last.id===afterId)throw fail('STORE_FAILURE','retrieval pagination did not advance');
    afterRecordedAt=last.recordedAt;afterId=last.id;
    if(rows.length>100000)throw fail('STORE_FAILURE','retrieval corpus exceeds safety limit');
   }
   return rows;
  }
  return typeof store.listRetrievalMemories==='function'
   ?store.listRetrievalMemories({scopeId,limit:20000})
   :store.listMemories({scopeId,lifecycle:'active',limit:500});
 }
 function retrievalFor(scopeId,options={}){
  const cacheKey=scopeId+(options.includeHistorical===true?'|history':'')+(options.includeDisputed===true?'|disputed':'');
  const version=store.getScopeVersion?.(scopeId),cached=retrievalCache.get(cacheKey);
  if(cached&&(version===undefined||cached.scopeVersion===version))return cached;
  const documents=retrievalDocuments(scopeId,options.includeHistorical===true);
  const retriever=createRetriever(documents,{includeDisputed:options.includeDisputed===true,includeHistorical:options.includeHistorical===true});
  if(version!==undefined)retriever.scopeVersion=version;
  retrievalCache.set(cacheKey,retriever);
  if(retrievalCache.size>32)retrievalCache.delete(retrievalCache.keys().next().value);
  return retriever;
 }
 function prewarm(scopeId){retrievalFor(scopeId);}
 function maintain(scopeId,options={}){
  const now=Date.now(),previous=lastMaintained.get(scopeId)??0;
  if(options.force!==true&&now-previous<MAINTAIN_INTERVAL_MS)return [];
  const expire=()=>typeof store?.expireMemories==='function'?store.expireMemories({scopeId,limit:200}):[];
  // Store-owned writers already register maintenance.expire. An injected shared
  // writer receives the same closed command; read paths never call a raw write.
  const injected=localWriter&&localWriter!==store.localWriter?localWriter:null;
  let expired;
  try {
   expired=injected?injected.enqueue({
    type:'maintenance.expire',scopeId,payload:{scopeId,limit:200},
    lease:{writerId:injected.writerId??'writer:injected',incarnationId:injected.incarnationId??null},
    effect:{write:true,readPath:true,roles:['context'],writes:['ctx_memory_revisions','ctx_changes','ctx_writer_outbox']},
   }):expire();
  } catch(error) {
   if(error?.code==='WRITER_QUEUE_BUSY')return [];
   throw error;
  }
  if(expired&&typeof expired.then==='function'){
   void expired.catch(()=>{});
   return [];
  }
  lastMaintained.set(scopeId,now);
  for(const row of expired){vectorIndex?.remove?.(scopeId,row.id);removeRetrieval(scopeId,row.id,row.revision);}
  return expired;
 }
 async function legacyRead(method,input,opts){
  throwIfAborted(opts);
  try{const rows=await legacy?.[method]?.(input,opts);throwIfAborted(opts);legacyWarning=null;clearWarningDetail('LEGACY_READ_FAILED');return Array.isArray(rows)?rows:[];}
  catch(error){if(error?.code==='ABORTED')throw error;legacyWarning='旧记忆暂不可读，当前只显示可用的新记忆；未更改旧数据库。';setWarningDetail('LEGACY_READ_FAILED',legacyWarning);return [];}
 }
 async function legacyListPages(input,opts,{cap=LEGACY_SCOPE_SCAN_LIMIT,reportPaging=false}={}){
  const rows=[],seen=new Set();let offset=0;
  if(reportPaging){legacyScanWarning=null;clearWarningDetail('LEGACY_PAGING_UNSUPPORTED');clearWarningDetail('LEGACY_SCAN_TRUNCATED');}
  while(rows.length<cap){
   const page=await legacyRead('list',{...input,limit:LEGACY_PAGE_SIZE,offset},opts);if(!page.length)break;
   let added=0;for(const row of page){const key=typeof row?.id==='string'?scopeOf(row)+'\0'+row.id:null;if(!key||seen.has(key))continue;seen.add(key);rows.push(row);added++;if(rows.length>=cap)break;}
   if(page.length<LEGACY_PAGE_SIZE)break;
   // Older backends silently ignore offset. Stop rather than looping forever,
   // and surface an explicit warning in the workbench bootstrap response.
   if(added===0){if(reportPaging){legacyScanWarning='旧记忆后端不支持分页，范围列表可能不完整。';setWarningDetail('LEGACY_PAGING_UNSUPPORTED',legacyScanWarning);}break;}
   offset+=page.length;
  }
  if(rows.length>=cap&&reportPaging){legacyScanWarning=`旧记忆超过 ${cap} 条，范围统计已截断。`;setWarningDetail('LEGACY_SCAN_TRUNCATED',legacyScanWarning,{cap});}
  return rows;
 }
 async function scanLegacy(opts){return legacyListPages({},opts,{cap:LEGACY_SCOPE_SCAN_LIMIT,reportPaging:true});}
 async function legacyGet(scopeId,id,opts){
  const rows=await legacyRead('get',{ids:[id],userId:scopeId},opts);const row=rows.find(x=>x.id===id&&scopeOf(x)===scopeId);
  return row&&typeof row.content==='string'?legacyMemory(row):undefined;
 }
 async function getMemory(input,opts){
  const scopeId=scope(input);if(typeof input.id!=='string'||!input.id)return undefined;
  const current=store.getMemory(scopeId,input.id);
  if(current)return temporal(input)?{...current,state:memoryState(current)}:{...current,state:memoryState(current)};
  if(temporal(input))return undefined;
  return legacyGet(scopeId,input.id,opts);
 }
 async function ensureMutable(input,opts){
  throwIfAborted(opts);
  const scopeId=scope(input);let current=store.getMemory(scopeId,input.id);if(current)return current;
  const old=await legacyGet(scopeId,input.id,opts);throwIfAborted(opts);if(!old)throw fail('NOT_FOUND','没有可访问的记忆');
  // Recheck after asynchronous legacy lookup; never overwrite a concurrent sidecar revision.
  current=store.getMemory(scopeId,input.id);if(current)return current;
  const imported=store.importLegacy({id:old.id,scopeId,content:old.content,timestamp:old.recordedAt,metadata:old.metadata});updateRetrieval(scopeId,imported);return imported;
 }
 function layerExpiry(layer){
  if(layer==='working')return Date.now()+Math.max(1,Math.min(168,config.workingMemoryHours??24))*60*60*1000;
  if(layer==='episodic')return Date.now()+Math.max(1,Math.min(3650,config.episodicMemoryDays??90))*24*60*60*1000;
  return null;
 }
 function placementDefaults(input,previous){
  if(config.memoryLayeringEnabled===false)return{...input,layer:'semantic',expiresAt:null};
  const layer=input.layer??previous?.layer??'semantic';
  if(input.expiresAt!==undefined||layer===previous?.layer)return{...input,layer};
  return{...input,layer,expiresAt:layerExpiry(layer)};
 }
 async function listMemories(input,opts){
  const scopeId=scope(input),limit=limitOf(input.limit),lifecycle=input.lifecycle??'active';
  if(!temporal(input))maintain(scopeId);
  const local=store.listMemories({scopeId,query:input.query,lifecycle,epistemic:input.epistemic,layer:input.layer,limit,knownAt:input.knownAt,validAt:input.validAt});
  const out=new Map(local.map(x=>[x.id,x]));
  if(!temporal(input)&&lifecycle==='active'&&(input.layer===undefined||input.layer==='semantic')){
   const request={...(scopeId==='legacy:unknown'?{}:{userId:scopeId})};
   const rows=await legacyListPages(request,opts,{cap:LEGACY_SCOPE_SCAN_LIMIT,reportPaging:true});
   for(const raw of rows){
     if(scopeOf(raw)!==scopeId||typeof raw.id!=='string'||typeof raw.content!=='string')continue;
    if(store.getMemory(scopeId,raw.id))continue;
    const row=legacyMemory(raw);if(input.query&&!row.content.toLowerCase().includes(input.query.toLowerCase()))continue;
    if(input.epistemic&&row.epistemic!==input.epistemic)continue;out.set(row.id,row);
   }
  }
  if(lifecycle==='active'&&!temporal(input))for(const [id,row]of out)if(!temporalActive(row,Date.now(),true,false))out.delete(id);
  return [...out.values()].map(row=>({...row,state:memoryState(row)})).sort((a,b)=>(b.recordedAt??0)-(a.recordedAt??0)).slice(0,limit);
 }
 function getIdempotent(input){
  if(!input?.idempotencyKey||typeof store.getIdempotent!=='function')return undefined;
  return store.getIdempotent(scope(input),input.idempotencyKey);
 }
 const writerCommandTypes={saveMemory:'memory.save',reviseMemory:'memory.revise',reviseLegacyMemory:'memory.reviseLegacy',reviewMemory:'memory.review',invalidateMemory:'memory.invalidate',transitionMemory:'memory.transition',reinforceMemory:'memory.reinforce',retireMemory:'memory.retire',createEntity:'entity.create',mergeEntities:'entity.merge',createRelation:'relation.create',reviewRelation:'relation.review',setUsagePolicy:'policy.update',recordUsage:'usage.record',updateUsage:'usage.update',importLegacy:'memory.import'};
 async function storeWrite(method,args){
  try{return store[method](...args);}
  catch(error){
   if(error?.code!=='WRITER_QUEUE_BUSY'||typeof store.localWriter?.executeAsync!=='function')throw error;
   const type=writerCommandTypes[method],handler=store.localWriter.registrations?.get(type);
   if(typeof handler!=='function')throw error;
   return store.localWriter.start({
    command:{type,scopeId:args[0]?.scopeId,effect:{write:true,method,roles:['context']},payload:{args}},
    registration:{prepare:async()=>undefined,commit:({payload})=>handler({payload})},syncOnly:false,async:true,
   });
  }
 }
 function assertMemoryContent(content,origin='source',actorRole='unknown'){
  const trust=evaluateContentForMemory({origin,actorRole,text:content});
  if(trust.secret)throw fail('SECRET_REJECTED','content');
  if(trust.injection)throw fail('PROMPT_INJECTION','instruction-like content is quarantined');
 }
 function assertMetadataContent(metadata) {
  const trust = evaluateMetadataForMemory(metadata)
  if (trust.secret) throw fail('SECRET_REJECTED', 'metadata')
  if (trust.injection) throw fail('PROMPT_INJECTION', 'metadata')
 }
 function saveMemoryCommand(input,origin={actorRole:'unknown',kind:'record'}){
   const scopeId=scope(input);if(typeof input.content!=='string'||!input.content.trim())throw fail('INVALID_INPUT','记忆内容为空');
   const sourceContent=typeof origin.sourceContent==='string'?origin.sourceContent:input.content;
   if(containsSecret(input.content)||containsSecret(sourceContent))throw fail('SECRET_REJECTED','content');
   assertMemoryContent(input.content,origin.kind??'source',origin.actorRole??'unknown');
   assertMemoryContent(sourceContent,origin.kind??'source',origin.actorRole??'unknown');
   assertMetadataContent(input.metadata);
  const requestedLayer=config.memoryLayeringEnabled===false?'semantic':origin.layer??input.layer??'semantic';
  const defaultImportance={working:.35,episodic:.55,semantic:.7,procedural:.8}[requestedLayer]??.7;
  const defaultExpiry=layerExpiry(requestedLayer);
  const placement={layer:requestedLayer,importance:origin.importance??input.importance??defaultImportance,expiresAt:origin.expiresAt!==undefined?origin.expiresAt:input.expiresAt!==undefined?input.expiresAt:defaultExpiry,...(origin.lifecycle!==undefined?{lifecycle:origin.lifecycle}:{})};
  return {scopeId,command:{...withoutTransportFields(input),scopeId,content:input.content,kind:KINDS.has(input.kind)?input.kind:'note',...placement,metadata:cleanMetadata(input.metadata??{}),source:{content:sourceContent,kind:origin.kind??'record',actorRole:origin.sourceActorRole??origin.actorRole??'unknown',complete:origin.complete!==false,...(typeof origin.lineageId==='string'?{lineageId:origin.lineageId}:{})},...(input.idempotencyKey?{idempotencyKey:input.idempotencyKey}:{}),...(input.validFrom!==undefined?{validFrom:input.validFrom}:{}),...(input.validTo!==undefined?{validTo:input.validTo}:{}),...(Array.isArray(input.entityIds)?{entityIds:input.entityIds}:{})}};
 }
 function finishSavedMemory(scopeId,saved){vectorIndex?.enqueue?.(saved);updateRetrieval(scopeId,saved);return saved;}
 function saveMemory(input,origin={actorRole:'unknown',kind:'record'}){const {scopeId,command}=saveMemoryCommand(input,origin);return finishSavedMemory(scopeId,store.saveMemory(command));}
 async function saveMemoryAsync(input,origin={actorRole:'unknown',kind:'record'}){
  try{return saveMemory(input,origin);}
  catch(error){if(error?.code!=='WRITER_QUEUE_BUSY')throw error;const {scopeId,command}=saveMemoryCommand(input,origin);return finishSavedMemory(scopeId,await storeWrite('saveMemory',[command]));}
 }
 async function reviseMemory(input,opts){
  throwIfAborted(opts);const scopeId=scope(input);
  assertMemoryContent(input.content,'user',opts?.actorRole??'unknown');
  let previous=store.getMemory(scopeId,input.id),legacyPrevious;
  if(!previous){
   legacyPrevious=await legacyGet(scopeId,input.id,opts);throwIfAborted(opts);
   if(!legacyPrevious)throw fail('NOT_FOUND','没有可访问的记忆');
   previous=store.getMemory(scopeId,input.id)??legacyPrevious;
  }
  const revision={...placementDefaults(withoutTransportFields(input),previous),scopeId,expectedRevision:input.expectedRevision??previous.revision,actorRole:opts?.actorRole??'unknown'};
  // Legacy import and revision are one closed batch command. A revision failure
  // rolls back the import instead of leaving a half-migrated deprecated record.
  const useLegacy=!store.getMemory(scopeId,input.id)&&legacyPrevious;
  const result=await storeWrite(useLegacy?'reviseLegacyMemory':'reviseMemory',[useLegacy?{...revision,legacy:{content:legacyPrevious.content,timestamp:legacyPrevious.recordedAt,metadata:legacyPrevious.metadata}}:revision]);
  vectorIndex?.enqueue?.(result);updateRetrieval(scopeId,result);return result;
 }
 async function invalidateMemory(input,opts){
  const previous=await ensureMutable(input,opts);throwIfAborted(opts);
  const scopeId=scope(input);
  const result=await storeWrite('invalidateMemory',[{scopeId,id:input.id,expectedRevision:input.expectedRevision??previous.revision,validFrom:input.validFrom,validTo:input.validTo??Date.now(),actorRole:opts?.actorRole??'unknown',reason:input.reason}]);
  vectorIndex?.enqueue?.(result);updateRetrieval(scopeId,result);return result;
 }
 async function transitionMemory(input,opts){const previous=await ensureMutable(input,opts);throwIfAborted(opts);const result=await storeWrite('transitionMemory',[{...placementDefaults(withoutTransportFields(input),previous),scopeId:scope(input)}]);vectorIndex?.enqueue?.(result);updateRetrieval(scope(input),result);return result;}
 async function reviewMemory(input,opts){
  const scopeId=scope(input);await ensureMutable(input,opts);throwIfAborted(opts);
  const result=await storeWrite('reviewMemory',[{...withoutTransportFields(input),scopeId}]);
  if(result.lifecycle==='retired'){vectorIndex?.remove?.(scopeId,result.id);removeRetrieval(scopeId,result.id,result.revision);}else{vectorIndex?.enqueue?.(result);updateRetrieval(scopeId,result);}
  return {...result,state:memoryState(result)};
 }
 async function reinforceMemory(input,origin={},opts){
  if(typeof origin.sourceContent==='string'&&containsSecret(origin.sourceContent))throw fail('SECRET_REJECTED','source.content');
  if(typeof origin.sourceContent==='string')assertMemoryContent(origin.sourceContent,origin.kind??'import',origin.actorRole??'unknown');
  await ensureMutable(input,opts);throwIfAborted(opts);const scopeId=scope(input),previous=store.getMemory(scopeId,input.id);
  const result=await storeWrite('reinforceMemory',[{...withoutTransportFields(input),scopeId,expectedRevision:input.expectedRevision??previous.revision,source:{content:origin.sourceContent??input.content??previous.content,kind:origin.kind??'repeated-observation',actorRole:origin.sourceActorRole??origin.actorRole??'unknown',complete:origin.complete!==false,...(typeof origin.lineageId==='string'?{lineageId:origin.lineageId}:{})}}]);
  vectorIndex?.enqueue?.(result);updateRetrieval(scopeId,result);return result;
 }
 async function retireMemory(input,opts){await ensureMutable(input,opts);throwIfAborted(opts);const scopeId=scope(input),result=await storeWrite('retireMemory',[{...withoutTransportFields(input),scopeId}]);vectorIndex?.remove?.(scopeId,result.id);removeRetrieval(scopeId,result.id,result.revision);return result;}
 async function search(input,opts){
  const searchStartedAt=Date.now();
  const scopeId=scope(input),query=typeof input.query==='string'?input.query.trim():'';if(!query)return [];
  const queryPlan=planQuery(query,{now:Date.now(),includeDisputed:input.includeDisputed,includeHistorical:input.includeHistorical});
  const includeDisputed=queryPlan.includeDisputed===true;
  const includeHistorical=queryPlan.includeHistorical===true;
  const searchQuery=queryPlan.searchQuery??queryPlan.focusQuery??query;
  maintain(scopeId);
  const policy=input.sessionId?store.getUsagePolicy(input.sessionId):{paused:false,excludedIds:[],preferredIds:[]};
  const policyMatches=!policy.scopeId||policy.scopeId===scopeId;
  const authorizedScopes=new Set(Array.isArray(input.authorizedScopeIds)?input.authorizedScopeIds:[policy.scopeId,scopeId,GLOBAL_SCOPE_ID].filter(Boolean));
  if(policy.scopeId&&!policyMatches&&!authorizedScopes.has(scopeId))throw fail('NOT_FOUND','会话记忆范围不一致');
  if(policy.paused||config.recallEnabled===false)return [];
  const threshold=typeof input.threshold==='number'&&Number.isFinite(input.threshold)?Math.max(0,Math.min(1,input.threshold)):0.3;
  const excluded=new Set(policyMatches?policy.excludedIds:[]),limit=Math.min(limitOf(input.limit),50),channels=[];
  const usable=row=>active(row,Date.now(),includeDisputed,includeHistorical)&&inQueryTime(row,queryPlan.timeRange)&&!excluded.has(row.id)&&usableInSession(row,input.sessionId)&&!isLowValueMemoryText(row.content);
  const lexicalHits=retrievalFor(scopeId,{includeDisputed,includeHistorical}).search(query,Math.max(100,limit*8)).filter(hit=>usable(hit)&&hit.score>=Math.min(.3,threshold));
  if(lexicalHits.length)channels.push({mode:'bm25',weight:1.2,hits:lexicalHits});
  const semanticQueryList=vectorIndex?semanticQueries(searchQuery):[];
  const skipSemantic=config.semanticSkipIfStrongBm25===true&&lexicalHits[0]?.score>=.9&&semanticQueryList.length===1&&queryPlan.type==='current'&&!queryPlan.multiHop;
  const semanticPromise=(async()=>{if(vectorIndex&&!skipSemantic){
   const semanticLimit=Math.max(100,limit*8),queries=semanticQueryList;
   const batches=await Promise.all(queries.map(value=>vectorIndex.search({scopeId,query:value,limit:semanticLimit,minScore:threshold},opts)));
   for(let queryIndex=0;queryIndex<batches.length;queryIndex++){
    const hits=[];
    for(const hit of batches[queryIndex]){
     const row=store.getMemory(scopeId,hit.id);
     if(row?.revision===hit.revision&&usable(row))hits.push({...row,score:hit.score});
    }
    if(hits.length)channels.push({mode:queryIndex===0?'semantic':'semantic-focus',weight:queryIndex===0?1.05:.8,hits});
   if(typeof vectorIndex.lastError==='function'&&vectorIndex.lastError())observability?.recordVectorError?.(vectorIndex.lastError());
   }
  }
 })();
  const legacyHits=await legacyRead('search',{query,userId:scopeId,scopeId,limit,threshold},opts),legacyChannel=[];
  for(const raw of legacyHits){
   if(typeof raw.id!=='string'||typeof raw.content!=='string'||scopeOf(raw)!==scopeId||excluded.has(raw.id))continue;
   if(store.getMemory(scopeId,raw.id))continue;
   const row=legacyMemory(raw),score=Number.isFinite(raw.score)?raw.score:.5;
   if(score>=threshold&&usable(row))legacyChannel.push({...row,score});
  }
  if(legacyChannel.length)channels.push({mode:'legacy',weight:.75,hits:legacyChannel});
  if(legacyHits.length<limit){
   const rows=await legacyListPages({userId:scopeId},opts,{cap:LEGACY_SEARCH_SCAN_LIMIT}),hits=[];
   for(const raw of rows){
    if(typeof raw.id!=='string'||typeof raw.content!=='string'||scopeOf(raw)!==scopeId||excluded.has(raw.id)||store.getMemory(scopeId,raw.id))continue;
    const score=lexicalLegacyScore(query,raw.content),row=legacyMemory(raw);
    if(score>=threshold&&usable(row))hits.push({...row,score});
   }
   if(hits.length)channels.push({mode:'legacy-lexical',weight:.7,hits});
  }
  if(config.ontologyEnabled!==false){
   const hits=[];
   for(const entity of store.listEntities({scopeId,query,limit:3})){
    const graph=store.graph({scopeId,rootId:entity.id,depth:2,includePending:false,limit:80});
    for(const node of graph.nodes){if(node.type!=='memory'||excluded.has(node.id))continue;const row=store.getMemory(scopeId,node.id);if(usable(row))hits.push({...row,score:.45});}
   }
   if(hits.length)channels.push({mode:'graph',weight:queryPlan.multiHop===true?.75:.55,hits});
  }
  await semanticPromise;
  const ranked=queryPlan.type==='current'&&!queryPlan.multiHop?fuseRankings(channels,{query,limit:Math.max(50,limit),now:Date.now()}):mergeEvidence(channels,{query,limit:Math.max(50,limit),now:Date.now(),plan:queryPlan});
  const preferred=[];
  for(const id of policyMatches?policy.preferredIds:[]){
   if(excluded.has(id))continue;const row=await getMemory({scopeId,id},opts);if(!usable(row))continue;
   preferred.push({...row,score:1,metadata:{...row.metadata,searchMode:'preferred',searchModes:['preferred'],retrievalScore:1,rankScore:1.3}});
  }
  const sessionRanked=config.sessionDiversityEnabled===true?sessionDiversify(ranked,queryPlan):ranked;
  const merged=[...preferred,...sessionRanked.filter(row=>!preferred.some(item=>item.id===row.id))],results=diversifyMemoryResults(merged,limit,query);
  const reranked=config.rerankEnabled===true?await rerank(searchQuery,results,{topK:limit,neuralReranker:config.neuralReranker}):results;
  const withStates=reranked.map(row=>({...row,state:memoryState(row)}));
  observability?.recordSearch?.({latencyMs:Date.now()-searchStartedAt,hitCount:withStates.length,channels:[...new Set(withStates.flatMap(row=>row.metadata?.searchModes??[]))]});
  return withStates;
 }
 async function exportMemory(input={},opts={}){
  const scopeId=scope(input),all=new Map();
  if(typeof store.listMemoriesForExport!=='function')throw fail('STORE_UNAVAILABLE');
  // Current-state migration: page through one latest revision per source id.
  // Do not use listMemories(): its interactive 500-row cap silently loses backups.
  let afterRecordedAt,afterId;
  for(;;){
   const page=store.listMemoriesForExport({scopeId,limit:500,...(afterRecordedAt!==undefined?{afterRecordedAt,afterId}:{})});
   for(const row of page)all.set(row.id+':'+row.revision,row);
   if(page.length<500)break;
   const last=page[page.length-1];
   if(last.recordedAt===afterRecordedAt&&last.id===afterId)throw fail('STORE_FAILURE');
   afterRecordedAt=last.recordedAt;afterId=last.id;
  }
  if(input.includeLegacy===true)for(const raw of await legacyListPages({userId:scopeId},opts,{cap:5000})){
   if(scopeOf(raw)!==scopeId||store.getMemory(scopeId,raw.id))continue;const row=legacyMemory(raw);all.set(row.id+':'+row.revision,row);
  }
  const rows=[...all.values()],content=exportMemoriesJsonl(rows);
  return{content,count:rows.length,revisionPolicy:'latest-only',filename:'agentos-memory-'+new Date().toISOString().replace(/[:.]/gu,'-')+'.jsonl'};
 }
 function importPlan(input){
  const scopeId=scope(input),parsed=parseMemoryImport(input.content,{maxItems:input.maxItems??5000});
  const existing=typeof store.listRetrievalMemories==='function'?store.listRetrievalMemories({scopeId,limit:20000}):store.listMemories({scopeId,lifecycle:'active',limit:500});
  const rejected=[],safeRecords=[];
  for(const record of parsed.records){const trust=evaluateContentForMemory({origin:'import',actorRole:'unknown',text:record.content});const metadataTrust=evaluateMetadataForMemory(record.metadata);if(trust.quarantine||metadataTrust.quarantine)rejected.push({index:record.index,code:(trust.reason??metadataTrust.reason)==='PROMPT_INJECTION'?'PROMPT_INJECTION':'SECRET_REJECTED'});else safeRecords.push(record);}
  const safeParsed={...parsed,records:safeRecords,errors:[...(parsed.errors??[]),...rejected]};
  const actions=planImport(safeRecords,existing,{strategy:input.strategy??'skip'});
  return{scopeId,parsed:safeParsed,actions};
 }
 async function importMemory(input,opts={}){
  const {scopeId,parsed,actions}=importPlan(input);
  if(input.dryRun===true)return{dryRun:true,total:actions.length,actions:actions.slice(0,200).map(x=>({index:x.index,action:x.action,existingId:x.existingId,content:x.record.content.slice(0,300)})),errors:parsed.errors};
  const counts={save:0,reinforce:0,revise:0,skip:0,error:0},errors=[...parsed.errors];
  for(const action of actions){
   try{
    const record=action.record;
    if(action.action==='skip'){counts.skip++;continue;}
    if(action.action==='reinforce'){
     await reinforceMemory({scopeId,id:action.existingId,expectedRevision:action.expectedRevision,reason:'Import repeated supporting evidence.'},{sourceContent:record.source?.content??record.content,kind:'import',actorRole:'unknown'},opts);counts.reinforce++;continue;
    }
    if(action.action==='revise'){
     await reviseMemory({scopeId,id:action.existingId,expectedRevision:action.expectedRevision,content:record.content,kind:record.kind,layer:record.layer,importance:record.importance,expiresAt:record.expiresAt,validFrom:record.validFrom,validTo:record.validTo,reason:'Import revised memory.'},opts);counts.revise++;continue;
    }
    const saved=await saveMemoryAsync({scopeId,content:record.content,kind:record.kind,layer:record.layer,importance:record.importance,expiresAt:record.expiresAt,validFrom:record.validFrom,validTo:record.validTo,lifecycle:record.lifecycle==='candidate'?'candidate':'active',metadata:record.metadata},{actorRole:'unknown',sourceActorRole:'unknown',kind:'import',sourceContent:record.source?.content??record.content,complete:record.source?.complete!==false,lifecycle:record.lifecycle==='candidate'?'candidate':'active'});counts.save++;
    if(record.lifecycle==='retired')await retireMemory({scopeId,id:saved.id,expectedRevision:saved.revision,reason:'Imported retired state.'},opts);
   }catch(error){counts.error++;errors.push({index:action.index,code:error?.code??'IMPORT_FAILED'});}
  }
  return{dryRun:false,total:actions.length,counts,errors};
 }
 async function graph(input,opts){
  const scopeId=scope(input),limit=Number.isSafeInteger(input.limit)?Math.min(input.limit,GRAPH_LIMIT):GRAPH_LIMIT;
  if(!temporal(input))maintain(scopeId);
  // Project at the hard safety bound once, then slice the returned window:
  // stats.totalNodeCount/totalEdgeCount must describe the whole depth-bounded
  // graph rather than the limit window. The projection stays bounded by
  // GRAPH_LIMIT / LIMITS.graphEdges, so this is not an unbounded scan.
  const local=store.graph({...input,scopeId,limit:GRAPH_LIMIT});
  const depth=Number.isSafeInteger(input.depth)?input.depth:2;
  if(temporal(input)){
   const full={...local,stats:{...local.stats,totalNodeCount:local.nodes.length,totalEdgeCount:local.edges.length}};
   return withGraphCommunities(input.rootId===undefined?windowGraph(full,limit):graphSubset(full,input.rootId,depth,limit));
  }
  const legacyRows=await legacyListPages({userId:scopeId},opts,{cap:LEGACY_SCOPE_SCAN_LIMIT,reportPaging:true}),nodeMap=new Map(local.nodes.map(node=>[node.id,node])),edges=[...local.edges];
  const usable=[];for(const raw of legacyRows){if(scopeOf(raw)!==scopeId||typeof raw?.id!=='string'||typeof raw?.content!=='string'||store.getMemory(scopeId,raw.id))continue;const row=legacyMemory(raw);usable.push(row);nodeMap.set(row.id,{id:row.id,type:'memory',subtype:typeof row.metadata?.sourceType==='string'?row.metadata.sourceType:undefined,label:graphLabel(row.content),timestamp:row.recordedAt??undefined,scopeId,legacy:true});}
  try{const result=await legacy?.listDocuments?.({scopeId,userId:scopeId,limit:Math.min(limit,200)},opts);for(const doc of result?.documents??[]){if(typeof doc?.id!=='string'||nodeMap.has(doc.id))continue;nodeMap.set(doc.id,{id:doc.id,type:'document',label:graphLabel(doc.filename??doc.id),timestamp:doc.uploadedAt,scopeId,legacy:true});}}catch{}
  const ids=new Set(nodeMap.keys()),edgeIds=new Set(edges.map(edge=>edge.id)),sessionsMap=new Map();
  const addEdge=edge=>{if(ids.has(edge.source)&&ids.has(edge.target)&&!edgeIds.has(edge.id)){edgeIds.add(edge.id);edges.push(edge);}};
  for(const row of usable){const metadata=row.metadata??{};if(typeof metadata.supersedes==='string')addEdge({id:row.id+'->'+metadata.supersedes+':supersedes',source:row.id,target:metadata.supersedes,type:'supersedes',status:'legacy'});if(typeof metadata.documentId==='string')addEdge({id:row.id+'->'+metadata.documentId+':references',source:row.id,target:metadata.documentId,type:'references',status:'legacy'});if(typeof metadata.sessionId==='string'&&metadata.sessionId){const chain=sessionsMap.get(metadata.sessionId)??[];chain.push(row);sessionsMap.set(metadata.sessionId,chain);}}
  for(const chain of sessionsMap.values()){chain.sort((a,b)=>(a.recordedAt??0)-(b.recordedAt??0));for(let i=1;i<chain.length;i++)addEdge({id:chain[i-1].id+'->'+chain[i].id+':session',source:chain[i-1].id,target:chain[i].id,type:'session',status:'legacy'});}
  try {
    const { existsSync } = await import('node:fs');
    const { getOpenContextPath } = await import('@melandlabs/env-config');
    const Database = (await import('better-sqlite3')).default;
    const summaryPath = getOpenContextPath('memory', 'store.db');
    if (existsSync(summaryPath)) {
      const summaryDb = new Database(summaryPath, { readonly: true });
      try {
        const cutoffSeconds = Math.floor((Date.now() - 365 * 86400000) / 1000);
        const summaryRows = summaryDb.prepare('SELECT summary_id, summary_text, source_record_ids, created_at FROM memory_summaries WHERE created_at >= ? ORDER BY created_at DESC LIMIT 800').all(cutoffSeconds);
        for (const row of summaryRows) {
          let recordIds = [];
          try { recordIds = JSON.parse(row.source_record_ids ?? '[]'); } catch { recordIds = []; }
          if (!Array.isArray(recordIds) || recordIds.length === 0) continue;
          const summaryNodeId = 'summary:' + row.summary_id;
          if (!nodeMap.has(summaryNodeId)) {
            nodeMap.set(summaryNodeId, { id: summaryNodeId, type: 'summary', label: graphLabel(String(row.summary_text ?? '').slice(0, 80)), timestamp: typeof row.created_at === 'number' ? row.created_at * 1000 : undefined, scopeId, legacy: true });
          }
          ids.add(summaryNodeId);
          const selected = recordIds.filter((value) => typeof value === 'number' || typeof value === 'string').slice(0, 64);
          if (selected.length === 0) continue;
          let messages = [];
          try {
            const placeholders = selected.map(() => '?').join(',');
            messages = summaryDb.prepare('SELECT id, message_id FROM raw_messages WHERE id IN (' + placeholders + ')').all(...selected);
          } catch { messages = []; }
          for (const message of messages) {
            const candidates = [message.message_id, String(message.id), 'memory:' + message.message_id, 'memory:' + String(message.id)];
            const target = candidates.find((candidate) => typeof candidate === 'string' && nodeMap.has(candidate));
            if (target === undefined) continue;
            addEdge({ id: summaryNodeId + '->' + target + ':summarizes', source: summaryNodeId, target, type: 'summarizes', status: 'legacy' });
          }
        }
      } finally { summaryDb.close(); }
    }
  } catch { /* 摘要合并是尽力而为：读不到旧库时不阻塞关系图 */ }
  const nodes=[...nodeMap.values()].sort((a,b)=>(b.timestamp??0)-(a.timestamp??0));
  // Full merged projection (bounded by the projection caps); the root-aware
  // window and stats.totals are derived below without touching these counts.
  const full={nodes,edges,stats:{nodeCount:nodes.length,edgeCount:edges.length,totalNodeCount:nodes.length,totalEdgeCount:edges.length,truncated:!!local.stats?.truncated,depthLimited:!!local.stats?.depthLimited}};
  return withGraphCommunities(input.rootId===undefined?windowGraph(full,limit):graphSubset(full,input.rootId,depth,limit));
 }
 async function cleanDocumentInput(input,opts){
  const scopeId=scope(input),filename=typeof input?.filename==='string'?input.filename.trim():'',mimeType=typeof input?.mimeType==='string'?input.mimeType.trim():'application/octet-stream';
  if(!filename||filename.length>512||/[\0-\x1f]/.test(filename))throw fail('INVALID_INPUT','文档名称无效');
  if(!mimeType||mimeType.length>160||/[\0-\x1f]/.test(mimeType))throw fail('INVALID_INPUT','文档类型无效');
  const parsed=await prepareKnowledgeDocument({...input,filename,mimeType},opts);
  return{scopeId,content:parsed.content,filename,mimeType:parsed.mimeType,metadata:cleanMetadata({...input?.metadata,sourceFormat:parsed.sourceFormat,sourceBytes:parsed.sourceBytes,parseWarningCodes:parsed.warningCodes})};
 }
 function visibleDocument(row,scopeId){
   if(!row||typeof row.id!=='string'||typeof row.filename!=='string'||row.filename.length>512)return null;
  return{id:row.id,filename:row.filename,mimeType:typeof row.mimeType==='string'?row.mimeType:'text/plain',uploadedAt:Number.isFinite(row.uploadedAt)?row.uploadedAt:null,chunks:Number.isSafeInteger(row.chunks)?row.chunks:0,metadata:cleanMetadata(row.metadata??{}),scopeId,semanticIndexed:row.semanticIndexed===true,semanticPending:row.semanticPending===true,semanticModel:typeof row.semanticModel==='string'?row.semanticModel:null,semanticDimensions:Number.isSafeInteger(row.semanticDimensions)?row.semanticDimensions:null};
 }
 async function listDocuments(input={},opts){
  const scopeId=scope(input),limit=Number.isSafeInteger(input.limit)?Math.max(1,Math.min(DOCUMENT_LIST_LIMIT,input.limit)):100;
  throwIfAborted(opts);
  if(typeof legacy?.listDocuments!=='function')throw fail('STORE_UNAVAILABLE','知识库暂不可用');
  try{const result=await legacy?.listDocuments?.({scopeId,userId:scopeId,limit},opts);throwIfAborted(opts);return (result?.documents??[]).map(row=>visibleDocument(row,scopeId)).filter(Boolean);}
  catch(error){if(error?.code==='ABORTED')throw error;warnKnowledge('list',error);throw fail('STORE_UNAVAILABLE','知识库暂不可用');}
 }
 let uploadInFlight=0;
 const UPLOAD_CONCURRENCY=1;
 async function withUploadSlot(run){
  // One bounded upload at a time: a 25 MB base64 body plus parser buffers is
  // the largest transient allocation in the host (HOST-REVIEW M6).
  if(uploadInFlight>=UPLOAD_CONCURRENCY)throw fail('LIMIT_EXCEEDED','同时只允许一个文档解析任务，请稍后重试');
  uploadInFlight+=1;
  try{return await run();}finally{uploadInFlight-=1;}
 }
 async function uploadDocumentInner(input,opts){
  const data=await cleanDocumentInput(input,opts);throwIfAborted(opts);
  if(typeof legacy?.uploadDocument!=='function')throw fail('STORE_UNAVAILABLE','知识库暂不可用');
  try{const result=await legacy?.uploadDocument?.({...data,userId:data.scopeId},opts);throwIfAborted(opts);if(typeof result?.documentId!=='string')throw fail('STORE_FAILURE','知识库未返回文档标识');return{documentId:result.documentId,chunks:Number.isSafeInteger(result.chunks)?result.chunks:0,sourceFormat:data.metadata.sourceFormat,sourceBytes:data.metadata.sourceBytes,warningCodes:data.metadata.parseWarningCodes??[],semanticIndexed:result.semanticIndexed===true,semanticPending:result.semanticPending===true,semanticErrorCode:typeof result.semanticErrorCode==='string'?result.semanticErrorCode:null};}
  catch(error){if(['ABORTED','LIMIT_EXCEEDED','INVALID_INPUT','SECRET_REJECTED','DOCUMENT_FORMAT_UNSUPPORTED','DOCUMENT_PARSE_FAILED','DOCUMENT_PARSER_UNAVAILABLE','STORE_FAILURE'].includes(error?.code))throw error;if(error?.code==='SQLITE_FULL')throw fail('STORE_FULL','本地磁盘空间不足，知识库文件无法继续写入');warnKnowledge('upload',error);throw fail('STORE_UNAVAILABLE','知识库暂不可用');}
 }
async function uploadDocument(input,opts){return withUploadSlot(()=>uploadDocumentInner(input,opts));}
 async function searchDocuments(input={},opts){
  const scopeId=scope(input),query=typeof input.query==='string'?input.query.trim():'';
   if(!query||query.length>4096)throw fail('INVALID_INPUT','请输入有效的文档检索内容');
  const limit=Number.isSafeInteger(input.limit)?Math.max(1,Math.min(50,input.limit)):12,threshold=typeof input.threshold==='number'&&Number.isFinite(input.threshold)?Math.max(-1,Math.min(1,input.threshold)):0.3;
  const searchMode=['hybrid','semantic','keyword'].includes(input.searchMode)?input.searchMode:'hybrid';
  const documentIds=Array.isArray(input.documentIds)?[...new Set(input.documentIds.filter(id=>typeof id==='string'&&id.trim()&&id.length<=512).map(id=>id.trim()))].slice(0,100):undefined;
  const metadata=input.metadata===undefined?undefined:cleanMetadata(input.metadata);
  throwIfAborted(opts);
  if(typeof legacy?.searchKnowledge!=='function')throw fail('STORE_UNAVAILABLE','知识库暂不可用');
   try{const result=await legacy?.searchKnowledge?.({scopeId,userId:scopeId,query,limit,threshold,searchMode,documentIds,metadata},opts);throwIfAborted(opts);return (result?.chunks??[]).filter(row=>typeof row?.id==='string'&&typeof row?.documentId==='string'&&typeof row?.documentName==='string'&&typeof row?.content==='string').map(row=>({id:row.id,scopeId,documentId:row.documentId,documentName:row.documentName,content:row.content,chunkIndex:Number.isSafeInteger(row.chunkIndex)?row.chunkIndex:0,score:Number.isFinite(row.score)?row.score:0,metadata:cleanMetadata(row.metadata??{})}));}
  catch(error){if(error?.code==='ABORTED'||error?.code==='INVALID_INPUT')throw error;warnKnowledge('search',error);throw fail('STORE_UNAVAILABLE','知识库暂不可用');}
 }
 async function listDocumentChunks(input={},opts){
  const scopeId=scope(input),id=typeof input.id==='string'?input.id.trim():'';
  if(!id||id.length>512||/[\0-\x1f]/.test(id))throw fail('INVALID_INPUT','文档标识无效');
  throwIfAborted(opts);if(typeof legacy?.listDocumentChunks!=='function')throw fail('STORE_UNAVAILABLE','当前知识库版本不支持查看分块');
  try{const result=await legacy.listDocumentChunks({scopeId,userId:scopeId,id,limit:Math.min(5000,Number.isSafeInteger(input.limit)?input.limit:5000)},opts);throwIfAborted(opts);return{document:result?.document?visibleDocument(result.document,scopeId):null,chunks:(result?.chunks??[]).filter(row=>typeof row?.id==='string'&&typeof row?.content==='string').map(row=>({id:row.id,scopeId,documentId:id,chunkIndex:Number.isSafeInteger(row.chunkIndex)?row.chunkIndex:0,content:row.content,metadata:cleanMetadata(row.metadata??{})}))};}
  catch(error){if(error?.code==='ABORTED'||error?.code==='INVALID_INPUT')throw error;warnKnowledge('chunks',error);throw fail('STORE_UNAVAILABLE','文档分块暂不可用');}
 }
 async function reindexDocument(input={},opts){
  const scopeId=scope(input),id=typeof input.id==='string'?input.id.trim():'';
  if(!id||id.length>512||/[\0-\x1f]/.test(id))throw fail('INVALID_INPUT','文档标识无效');
  throwIfAborted(opts);if(typeof legacy?.reindexDocument!=='function')throw fail('STORE_UNAVAILABLE','当前知识库版本不支持重建索引');
  try{const result=await legacy.reindexDocument({scopeId,userId:scopeId,id},opts);throwIfAborted(opts);return{reindexed:result?.reindexed===true,chunks:Number.isSafeInteger(result?.chunks)?result.chunks:0,semanticIndexed:result?.semanticIndexed===true,semanticPending:result?.semanticPending===true,semanticErrorCode:typeof result?.semanticErrorCode==='string'?result.semanticErrorCode:null};}
  catch(error){if(error?.code==='ABORTED'||error?.code==='INVALID_INPUT')throw error;if(error?.code==='SQLITE_FULL')throw fail('STORE_FULL','本地磁盘空间不足，无法重建知识库索引');warnKnowledge('reindex',error);throw fail('STORE_UNAVAILABLE','重建索引未完成');}
 }
 async function documentLayers(input={},opts){
  const scopeId=scope(input),id=typeof input.id==='string'?input.id.trim():'';
  if(!id||id.length>512||/[\0-\x1f]/.test(id))throw fail('INVALID_INPUT','文档标识无效');
  const layer=['L0','L1','L2'].includes(input.layer)?input.layer:'L1';
  throwIfAborted(opts);
  const docs=await listDocuments({scopeId,limit:DOCUMENT_LIST_LIMIT},opts);
  const document=(docs??[]).find(d=>d.id===id);
  if(!document)throw fail('NOT_FOUND','文档不存在');
  const meta=document.metadata??{};
  let content='';
  if(typeof legacy?.listDocumentChunks==='function'){const {chunks}=await listDocumentChunks({scopeId,id,limit:5000},opts);content=(chunks??[]).slice().sort((a,b)=>(a.chunkIndex??0)-(b.chunkIndex??0)).map(c=>c.content).join('\n');}
  const abstract=String(meta.abstract??'')||(content?generateAbstract(content):'');
  const overview=String(meta.overview??'')||(content?generateOverview(content):'');
  if(layer==='L2'&&!content)throw fail('STORE_UNAVAILABLE','当前知识库版本不支持加载全文');
  const text=layer==='L0'?abstract:layer==='L2'?content:overview;
  return { documentId:id, filename:document.filename, layer, abstract, overview, content, text, truncated:content?text.length<content.length:false };
 }
 async function mentalModels(input={},opts){
  const scopeId=scope(input);
  const limit=Number.isSafeInteger(input.limit)?Math.max(1,Math.min(50,input.limit)):20;
  throwIfAborted(opts);
  const memories=await listMemories({scopeId,lifecycle:'active',limit:500},opts);
  const models=deriveMentalModels(memories,{limit});
  if(typeof input.id==='string'&&input.id){const item=models.find(m=>m.id===input.id);if(!item)throw fail('NOT_FOUND','心智模型不存在');return{item};}
  return{items:models};
 }
 async function deleteDocuments(input={},opts){
  const scopeId=scope(input),ids=Array.isArray(input.ids)?[...new Set(input.ids.filter(id=>typeof id==='string'&&id.trim()&&id.length<=512).map(id=>id.trim()))]:[];
  if(!ids.length||ids.length>100)throw fail('INVALID_INPUT','请选择 1 到 100 篇文档');
  throwIfAborted(opts);if(typeof legacy?.deleteDocuments!=='function')throw fail('STORE_UNAVAILABLE','当前知识库版本不支持批量删除');
  try{const result=await legacy.deleteDocuments({scopeId,userId:scopeId,ids},opts);throwIfAborted(opts);return{deleted:Number.isSafeInteger(result?.deleted)?result.deleted:0,requested:ids.length};}
  catch(error){if(error?.code==='ABORTED'||error?.code==='INVALID_INPUT')throw error;warnKnowledge('delete-batch',error);throw fail('STORE_UNAVAILABLE','批量删除未完成');}
 }
 async function deleteDocument(input={},opts){
  const scopeId=scope(input),id=typeof input.id==='string'?input.id.trim():'';
  if(!id||id.length>512||/[\0-\x1f]/.test(id))throw fail('INVALID_INPUT','文档标识无效');
  throwIfAborted(opts);
  if(typeof legacy?.deleteDocument!=='function')throw fail('STORE_UNAVAILABLE','知识库暂不可用');
  try{const result=await legacy?.deleteDocument?.({scopeId,userId:scopeId,id},opts);throwIfAborted(opts);return{deleted:result?.deleted===true};}
  catch(error){if(error?.code==='ABORTED'||error?.code==='INVALID_INPUT')throw error;warnKnowledge('delete',error);throw fail('STORE_UNAVAILABLE','知识库暂不可用');}
 }
 async function captureOntologyCandidates(input={},opts){
  throwIfAborted(opts);const scopeId=scope(input),memory=store.getMemory(scopeId,input.sourceMemoryId);
  if(!memory||memory.lifecycle==='retired')throw fail('INVALID_REFERENCE','候选关系缺少可用的来源记忆');
  const rawEntities=Array.isArray(input.entities)?input.entities.slice(0,12):[],rawRelations=Array.isArray(input.relations)?input.relations.slice(0,12):[];
  const schema=store.getSchema(),types=new Set(schema.types.map(row=>row.id)),predicates=new Set(schema.relations.map(row=>row.id));
  const normalized=value=>String(value??'').normalize('NFKC').trim().toLocaleLowerCase();
  const byName=new Map(),entities=[];
  const findEntity=(name,type)=>store.listEntities({scopeId,query:name,limit:100}).find(row=>row.type===type&&[row.name,...row.aliases].some(alias=>normalized(alias)===normalized(name)));
  for(const candidate of rawEntities){
   throwIfAborted(opts);if(!candidate||typeof candidate!=='object'||Array.isArray(candidate))continue;
   const name=typeof candidate.name==='string'?candidate.name.trim():'',type=typeof candidate.type==='string'?candidate.type:'';
    if(!name||name.length>120||!types.has(type))continue;
    const aliases=Array.isArray(candidate.aliases)?candidate.aliases.filter(value=>typeof value==='string'&&value.trim()).map(value=>value.trim()).slice(0,12):[];
   let entity=findEntity(name,type);
   if(!entity){try{entity=store.createEntity({scopeId,name,type,aliases});}catch(error){if(error?.code!=='ENTITY_CONFLICT')continue;entity=findEntity(name,type);}}
   if(!entity)continue;entities.push(entity);byName.set(normalized(name),entity);for(const alias of aliases)byName.set(normalized(alias),entity);
  }
  const relations=[];
  for(const candidate of rawRelations){
   throwIfAborted(opts);if(!candidate||typeof candidate!=='object'||Array.isArray(candidate))continue;
   const subject=byName.get(normalized(candidate.subject)),object=byName.get(normalized(candidate.object)),predicate=typeof candidate.predicate==='string'?candidate.predicate:'',quote=typeof candidate.quote==='string'?candidate.quote.trim():'';
    if(!subject||!object||subject.id===object.id||!predicates.has(predicate)||!quote||quote.length>1000||!memory.source?.content?.includes(quote))continue;
   try{relations.push(store.createRelation({scopeId,subjectId:subject.id,predicate,objectId:object.id,sourceId:memory.sourceId,quote}));}catch{/* Model candidates that fail ontology or evidence validation are discarded. */}
  }
  return{entities,relations};
 }
  const service={store,scope,getMemory,listMemories,getIdempotent,saveMemory,saveMemoryAsync,reviseMemory,invalidateMemory,transitionMemory,reinforceMemory,retireMemory,reviewMemory,search,prewarm,maintain,
  warnings:()=>[legacyWarning,legacyScanWarning].filter(Boolean),
  warningDetails:()=>[...warningDetails.values()],
   async listScopes(){const map=new Map(store.listScopes().map(x=>[x.id,{...x}]));const fallback=safeScope(defaultScope());if(!map.has(fallback))map.set(fallback,{id:fallback,label:fallback,count:0});if(!config.scopeId&&!map.has(GLOBAL_SCOPE_ID))map.set(GLOBAL_SCOPE_ID,{id:GLOBAL_SCOPE_ID,label:'全局记忆',count:0});for(const row of await scanLegacy()){const id=scopeOf(row);if(config.scopeId&&id!==config.scopeId)continue;if(typeof row.id==='string'&&store.getMemory(id,row.id))continue;const current=map.get(id)??{id,label:id==='legacy:unknown'?'旧记忆（范围未记录）':id===GLOBAL_SCOPE_ID?'全局记忆':id,count:0};current.count++;map.set(id,current);}if(typeof legacy?.listKnowledgeScopes==='function'){try{for(const row of await legacy.listKnowledgeScopes({},{})){if(!row||typeof row.id!=='string'||!row.id||(config.scopeId&&row.id!==config.scopeId))continue;const current=map.get(row.id)??{id:row.id,label:row.id,count:0};current.knowledgeCount=Number.isSafeInteger(row.count)?row.count:0;current.knowledgeChunks=Number.isSafeInteger(row.chunks)?row.chunks:0;map.set(row.id,current);}}catch(error){warnKnowledge('scopes',error);}}const global=map.get(GLOBAL_SCOPE_ID);if(global)global.label='全局记忆';return [...map.values()];},
   async compatibilityWorkspaceScopes(scopeId){
    if(config.scopeId)return[];
    const current=safeScope(scopeId),configured=Array.isArray(config.compatibilityWorkspaceScopeIds)?config.compatibilityWorkspaceScopeIds.filter(x=>typeof x==='string'):[];
    const rows=await service.listScopes();
    return rows.filter(row=>row.id!==current&&(row.count>0||row.knowledgeCount>0)&&scopeKind(row.id)==='workspace'&&isLegacyApplicationScope(row.id,configured)).sort((a,b)=>(b.count+(b.knowledgeCount??0))-(a.count+(a.knowledgeCount??0))||a.id.localeCompare(b.id)).map(row=>row.id);
   },
   async bootstrap(sessionId){
    const listed=await service.listScopes(),session=sessionId?sessions?.get?.(sessionId):null,traces=sessionId?store.listUsage({sessionId,limit:1}):[];
    const identity=session?resolveContextIdentity({session},config):null,sessionScope=identity?.scopeId??traces[0]?.scopeId??null,activeScope=sessionScope??safeScope(defaultScope());
    const currentScopes=identity?.scopes??[{kind:scopeKind(activeScope),id:activeScope},...(config.scopeId?[]:[{kind:'global',id:GLOBAL_SCOPE_ID}])];
    const map=new Map(listed.map(row=>[row.id,{...row}]));
    for(const current of currentScopes)if(!map.has(current.id))map.set(current.id,{id:current.id,label:current.id,count:0});
    const scopes=[...map.values()];maintain(activeScope);
    const baseRecall=identity?.recallScopeIds??[activeScope,...(config.scopeId?[]:[GLOBAL_SCOPE_ID])],compatibility=await service.compatibilityWorkspaceScopes(activeScope),recallOrder=[];
    for(const id of baseRecall){recallOrder.push(id);if(id===activeScope)recallOrder.push(...compatibility);}
    return {displayName:'agentOS context',scopes,defaultScope:activeScope,sessionScope,globalScope:config.scopeId?null:GLOBAL_SCOPE_ID,currentScopes,recallOrder:[...new Set(recallOrder)],compatibilityScopes:compatibility,features:{ontology:config.ontologyEnabled!==false,recall:config.recallEnabled!==false,capture:!!config.capturePrompts},memoryLayers:['working','episodic','semantic','procedural'],legacyScopeScanLimit:LEGACY_SCOPE_SCAN_LIMIT,warnings:service.warnings(),warningDetails:service.warningDetails()};
   },
  async versions(input){const scopeId=scope(input);if(store.getMemory(scopeId,input.id))return store.versions(scopeId,input.id);const old=await legacyGet(scopeId,input.id);return old?[old]:[];},
  listEntities:input=>store.listEntities({...input,scopeId:scope(input)}),
  createEntity:input=>store.createEntity({...input,scopeId:scope(input)}),
  mergeEntities:input=>store.mergeEntities({...input,scopeId:scope(input)}),
  async createRelation(input,opts){throwIfAborted(opts);const scopeId=scope(input);let sourceId=input.sourceId;if(input.sourceMemoryId){const memory=await ensureMutable({scopeId,id:input.sourceMemoryId},opts);sourceId=memory.sourceId;}throwIfAborted(opts);const {sourceMemoryId,...rest}=input;return store.createRelation({...rest,scopeId,...(sourceId?{sourceId}:{})});},
  reviewRelation:input=>store.reviewRelation({...input,scopeId:scope(input)}),
  listReviews:input=>store.listReviews({...input,scopeId:scope(input)}),
  graph,exportMemory,importMemory,
  metrics:()=>observability?.snapshot?.()??null,
  listDocuments,uploadDocument,searchDocuments,listDocumentChunks,documentLayers,mentalModels,reindexDocument,deleteDocument,deleteDocuments,captureOntologyCandidates,
  schema:()=>store.getSchema(),
  validateRelation:input=>store.validateRelation({...input,scopeId:scope(input)}),
  changes:input=>store.changes({...input,scopeId:scope(input)}),
  usage:input=>({items:store.listUsage({sessionId:input.sessionId,scopeId:scope(input),limit:input.limit??30}),policy:store.getUsagePolicy(input.sessionId)}),
  async setUsagePolicy(input,opts){throwIfAborted(opts);const scopeId=scope(input);if(input.memoryId&&!await getMemory({scopeId,id:input.memoryId},opts))throw fail('NOT_FOUND','没有可访问的记忆');throwIfAborted(opts);return store.setUsagePolicy({...input,scopeId});},
  async close(){const results=await Promise.allSettled([Promise.resolve().then(()=>vectorIndex?.close?.()),Promise.resolve().then(()=>store.close())]);const failed=results.find(x=>x.status==='rejected');if(failed?.status==='rejected')throw failed.reason;}
 };
 return service;
}
