/** Deterministic hybrid retrieval: BM25, RRF fusion, temporal validity and MMR. */
const STOP=new Set(['a','an','and','are','as','at','be','been','being','by','can','could','did','do','does','for','from','had','has','have','how','if','in','into','is','it','its','may','might','of','on','or','should','that','the','their','them','there','these','they','this','those','to','was','were','what','when','where','which','who','why','will','with','would']);
const clamp=(x,min=0,max=1)=>Math.max(min,Math.min(max,x));
export const DEFAULT_LEGACY_TAIL_WEIGHT=.1;
export const DEFAULT_LEGACY_TAIL_QUERY_PATTERN=/\b(?:would|might|could|likely|potentially|suspected|nickname|challenges?|advice|appropriate)\b/iu;
export function normalizeKey(value){return String(value??'').normalize('NFKC').toLocaleLowerCase().replace(/[\p{P}\p{S}\s]+/gu,' ').trim();}
function englishStem(term){
 if(/ies$/u.test(term)&&term.length>4)return term.slice(0,-3)+'y';
 if(/(ing|edly|ed)$/u.test(term)&&term.length>6)return term.replace(/(ing|edly|ed)$/u,'');
 if(/(ly|es|s)$/u.test(term)&&term.length>4&&!term.endsWith('ss'))return term.replace(/(ly|es|s)$/u,'');
 return term;
}
export function tokenize(text){
 const normalized=String(text??'').normalize('NFKC').toLocaleLowerCase(),tokens=[];
 for(const term of normalized.split(/[^\p{L}\p{N}]+/u)){
  if(!term)continue;
  if(/^[a-z]+$/u.test(term)){
   if(term.length<2||STOP.has(term))continue;
   tokens.push(term);const stem=englishStem(term);if(stem!==term)tokens.push(stem);
  }else if(/^\p{Script=Han}+$/u.test(term)){
   if(term.length===1)tokens.push(term);
   if(term.length<=24)tokens.push(term);
   for(let i=0;i<term.length-1;i++)tokens.push(term.slice(i,i+2));
  }else if(term.length>=2)tokens.push(term);
 }
 // Ordered adjacent terms provide a cheap cross-encoder-like phrase signal on
 // top of bag-of-words BM25, without any model or external dictionary.
 for(const phrase of normalized.match(/[a-z0-9]+(?:\s+[a-z0-9]+)+/gu)??[]){
  const words=phrase.split(/\s+/u).filter(x=>x.length>=2&&!STOP.has(x)).map(englishStem);
  for(let i=0;i<words.length-1;i++)tokens.push(words[i]+'_'+words[i+1]);
 }
 return tokens.slice(0,24000);
}
function termSet(text){return new Set(tokenize(text));}
export function similarity(a,b){
 const left=termSet(a?.content??a),right=termSet(b?.content??b);if(!left.size||!right.size)return 0;
 let shared=0;for(const term of left)if(right.has(term))shared++;
 return shared/(left.size+right.size-shared);
}
export function temporalActive(row,at=Date.now()){
 if(!row||(row.lifecycle??'active')!=='active'||['contested','refuted'].includes(row.epistemic))return false;
 if(row.expiresAt!==undefined&&row.expiresAt!==null&&row.expiresAt<=at)return false;
 if(Number.isFinite(row.validFrom)&&row.validFrom>at)return false;
 if(Number.isFinite(row.validTo)&&row.validTo<=at)return false;
 return true;
}
function scopeKey(memory){return String(memory?.scopeId??'')+'\0'+memory?.id;}
function canonical(value){
 if(Array.isArray(value))return value.map(canonical);
 if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
 return value;
}
function sameMemory(left,right){
 const fields=['scopeId','id','revision','content','kind','layer','importance','expiresAt','lifecycle','epistemic','validFrom','validTo','recordedAt','timestamp','sourceId','source','metadata'];
 return JSON.stringify(canonical(Object.fromEntries(fields.map(key=>[key,left?.[key]??null]))))===JSON.stringify(canonical(Object.fromEntries(fields.map(key=>[key,right?.[key]??null]))));
}
function revisionConflict(){return Object.assign(new Error('Conflicting memory revision'),{code:'VERSION_CONFLICT'});}
function buildDocs(memories){
 const latest=new Map();
 for(const memory of memories){
  if(!memory||typeof memory.id!=='string'||typeof memory.content!=='string')continue;
  const revision=Number.isSafeInteger(memory.revision)?memory.revision:1,key=scopeKey(memory),previous=latest.get(key);
  if(previous&&revision===previous.revision&&!sameMemory(previous.memory,memory))throw revisionConflict();
  if(!previous||revision>previous.revision)latest.set(key,{memory,revision});
 }
 const docs=[],df=new Map(),revisions=new Map();let total=0;
 for(const {memory,revision} of latest.values()){
  const tokens=tokenize(memory.content),tf=new Map();
  for(const token of tokens)tf.set(token,(tf.get(token)??0)+1);
  for(const token of tf.keys())df.set(token,(df.get(token)??0)+1);
  total+=tokens.length;docs.push({memory,tf,length:tokens.length});revisions.set(scopeKey(memory),revision);
 }
 return{docs,df,total,revisions,average:docs.length?total/docs.length:0};
}
export function createBm25Index(memories,options={}){
 const {docs,df,total,revisions}=buildDocs(memories),k1=options.k1??1.2,b=options.b??0.75;
 let average=docs.length?total/docs.length:0,totalLength=total;
 const idf=token=>{const N=docs.length;return Math.log(1+(N-(df.get(token)??0)+.5)/((df.get(token)??0)+.5));};
 const detach=index=>{
  const [doc]=docs.splice(index,1);totalLength-=doc.length;
  for(const token of doc.tf.keys()){const next=(df.get(token)??0)-1;if(next>0)df.set(token,next);else df.delete(token);}
  average=docs.length?totalLength/docs.length:0;
 };
 const remove=(id,options={})=>{
  const scopeId=options.scopeId,tombstone=Number.isSafeInteger(options.revision)?options.revision:undefined;
  let removed=false;
  for(let index=docs.length-1;index>=0;index--)if(docs[index].memory.id===id&&(scopeId===undefined||docs[index].memory.scopeId===scopeId)){
   const key=scopeKey(docs[index].memory),current=revisions.get(key)??1;
   if(tombstone!==undefined&&current>tombstone)continue;
   detach(index);revisions.set(key,Math.max(current,tombstone??current));removed=true;
  }
  if(!removed&&tombstone!==undefined&&scopeId!==undefined){const key=scopeKey({id,scopeId}),current=revisions.get(key)??0;if(tombstone>current){revisions.set(key,tombstone);return true;}}
  average=docs.length?totalLength/docs.length:0;return removed;
 };
 const upsert=memory=>{
  if(!memory||typeof memory.id!=='string'||typeof memory.content!=='string')return false;
  const key=scopeKey(memory),revision=Number.isSafeInteger(memory.revision)?memory.revision:1,current=revisions.get(key)??0;
  if(revision<current)return false;
  if(revision===current){const existing=docs.find(doc=>scopeKey(doc.memory)===key);if(!existing)return false;if(sameMemory(existing.memory,memory))return true;throw revisionConflict();}
  for(let index=docs.length-1;index>=0;index--)if(scopeKey(docs[index].memory)===key)detach(index);
  const tokens=tokenize(memory.content),tf=new Map();
  for(const token of tokens)tf.set(token,(tf.get(token)??0)+1);
  for(const token of tf.keys())df.set(token,(df.get(token)??0)+1);
  totalLength+=tokens.length;docs.push({memory,tf,length:tokens.length});revisions.set(key,revision);average=docs.length?totalLength/docs.length:0;
  return true;
 };
 return{get size(){return docs.length},upsert,remove,search(query,limit=10,predicate){
  const terms=[...new Set(tokenize(query))],scored=[];
  for(const doc of docs){if(predicate&&!predicate(doc.memory))continue;let score=0,covered=0;
   for(const term of terms){const f=doc.tf.get(term);if(!f)continue;covered++;
    const phraseWeight=term.includes('_')?.65:1;
    score+=phraseWeight*idf(term)*(f*(k1+1))/(f+k1*(1-b+b*(average?doc.length/average:0)));}
   if(score>0)scored.push({id:doc.memory.id,memory:doc.memory,score,coverage:terms.length?covered/terms.length:0});
  }
  scored.sort((a,b2)=>b2.score-a.score||String(a.id).localeCompare(String(b2.id)));
  const max=scored[0]?.score??1;
  return scored.slice(0,Math.max(1,Math.min(500,limit))).map(hit=>({...hit,score:hit.score/max}));
 }};
}
const DATE_MONTHS=/(january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}(?:,?\s+\d{4})?/giu;
function dateSignals(query){
 const raw=String(query??'').toLocaleLowerCase(),signals=new Set();
 for(const match of raw.matchAll(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/gu))signals.add(match[0]);
 for(const match of raw.matchAll(DATE_MONTHS))signals.add(match[0].replace(/\s+/gu,' '));
 for(const match of raw.matchAll(/(?:\d{1,2}\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{4}/giu))signals.add(match[0]);
 return[...signals];
}
function dateBoost(query,content){
 const signals=dateSignals(query);if(!signals.length)return 0;
 const text=String(content??'').toLocaleLowerCase().replace(/\s+/gu,' ');
 let hits=0;for(const signal of signals){if(text.includes(signal))hits++;else{
  const month=signal.match(/(january|february|march|april|may|june|july|august|september|october|november|december)/u)?.[1];
  const day=signal.match(/\b(\d{1,2})\b/u)?.[1];if(month&&day&&text.includes(month)&&new RegExp('\\b'+Number(day)+'\\b','u').test(text))hits++;
 }}
 return hits?Math.min(.12,.06*hits):0;
}
export function broadLexicalScore(query,content){
 const q=normalizeKey(query),text=normalizeKey(content);
 if(!q||!text)return 0;
 if(text.includes(q))return .8;
 const terms=[...new Set(tokenize(query).filter(term=>!term.includes('_')))];
 if(!terms.length)return 0;
 let matched=0;for(const term of terms)if(text.includes(term))matched++;
 return matched?Math.min(.79,.35+.45*matched/terms.length):0;
}
export function rescueTail(rows,query,weight=DEFAULT_LEGACY_TAIL_WEIGHT,pattern=DEFAULT_LEGACY_TAIL_QUERY_PATTERN){
 if(pattern&&!pattern.test(query))return rows;
 if(!(weight>0)||rows.length<=3)return rows;
 const head=rows.slice(0,3),ceiling=Number(head[2]?.metadata?.rankScore??head[2]?.score??1)-1e-9,tail=rows.slice(3).map(row=>{
  const broad=broadLexicalScore(query,row.content),base=Number(row.metadata?.rankScore??row.score??0),score=Math.max(0,Math.min(ceiling,base+weight*broad));
  return {...row,score,metadata:{...(row.metadata??{}),rankScore:score,legacyBroadScore:broad}};
 });
 tail.sort((a,b)=>(b.metadata?.rankScore??0)-(a.metadata?.rankScore??0)||String(a.id).localeCompare(String(b.id)));
 return [...head,...tail];
}
function recencyOf(row,now){
 const at=Number(row?.recordedAt??row?.timestamp);if(!Number.isFinite(at))return .35;
 return clamp(1-Math.max(0,now-at)/(1000*60*60*24*180));
}
function augment(hit,query,now){
 const row=hit.memory??hit,content=String(row.content??''),normalized=normalizeKey(content),q=normalizeKey(query);
 const phrase=q.length>=4&&normalized.includes(q)?.16:0,coverage=hit.coverage??0;
 const importance=clamp(Number(row.importance??.5))*.055,layer={working:.015,episodic:.035,semantic:.025,procedural:.045}[row.layer]??.02;
 const score=clamp(hit.score*.72+coverage*.08+phrase+dateBoost(query,content)+recencyOf(row,now)*.025+importance+layer,0,1.25);
 return{...row,score:Math.min(1,score),metadata:{...(row.metadata??{}),retrievalScore:hit.score,rankScore:score,searchMode:hit.searchMode??'bm25',searchModes:hit.searchModes??['bm25']}};
}
function rankWithIndex(index,query,options={}){
 const limit=Math.max(1,Math.min(100,options.limit??10)),now=options.now??Date.now();
 const hits=index.search(query,Math.max(limit*8,50),memory=>temporalActive(memory,now));
 const ranked=hits.map(hit=>augment(hit,query,now)).sort((a,b)=>(b.metadata.rankScore??0)-(a.metadata.rankScore??0)||String(a.id).localeCompare(String(b.id)));
 return diversify(rescueTail(ranked,query,options.legacyTailWeight??DEFAULT_LEGACY_TAIL_WEIGHT,options.legacyTailQueryPattern??DEFAULT_LEGACY_TAIL_QUERY_PATTERN),limit,options.diversity??.82);
}
export function rankMemories(query,memories,options={}){
 return rankWithIndex(createBm25Index(memories,options),query,options);
}
export function diversify(rows,limit=10,threshold=.82){
 const selected=[];
 for(const row of rows){if(selected.length>=limit)break;
  const near=selected.some(other=>similarity(row.content,other.content)>=threshold);
  if(!near)selected.push(row);
 }
 for(const row of rows){if(selected.length>=limit)break;if(!selected.includes(row))selected.push(row);}
 return selected.slice(0,limit);
}
export function fuseRankings(channels,options={}){
 const now=options.now??Date.now(),byId=new Map(),k=options.rrfK??60;
 for(const channel of channels){
  const mode=channel.mode??'unknown',weight=channel.weight??1,hits=channel.hits??[];
  const max=Math.max(...hits.map(x=>Number(x.score)||0),0)||1;
  hits.forEach((hit,index)=>{
   const row=hit.memory??hit.row??hit;if(!row?.id)return;
   const id=row.id,existing=byId.get(id)??{row,modes:new Set(),raw:0,semantic:0};
   const normalized=clamp((Number(hit.score)||0)/max),rrf=1/(k+index+1);
   existing.raw+=weight*(normalized*.75+(rrf/(1/k))*.25);existing.modes.add(mode);
   if(mode.startsWith('semantic'))existing.semantic=Math.max(existing.semantic,normalized);
   byId.set(id,existing);
  });
 }
 const rows=[];
 for(const {row,modes,raw,semantic}of byId.values()){
  const hit=augment({memory:row,score:clamp(raw/2),coverage:0},options.query??'',now);
  hit.metadata.searchModes=[...modes].sort();hit.metadata.searchMode=hit.metadata.searchModes[0];hit.metadata.searchModeCount=modes.size;
  hit.metadata.rankScore=clamp(hit.metadata.rankScore+Math.min(.12,(modes.size-1)*.045)+semantic*.08,0,1.25);
  hit.score=Math.min(1,hit.metadata.rankScore);rows.push(hit);
 }
 rows.sort((a,b)=>b.metadata.rankScore-a.metadata.rankScore||String(a.id).localeCompare(String(b.id)));
 return diversify(rescueTail(rows,options.query??'',options.legacyTailWeight??DEFAULT_LEGACY_TAIL_WEIGHT,options.legacyTailQueryPattern??DEFAULT_LEGACY_TAIL_QUERY_PATTERN),options.limit??10,options.diversity??.82);
}
export function createRetriever(memories,options={}){
 let index=createBm25Index(memories,options);
 return{search(query,limit=10){return rankWithIndex(index,query,{...options,limit});},update(next){index=createBm25Index(next,options);},upsert(memory){return index.upsert(memory);},remove(id,options){return index.remove(id,options);},get size(){return index.size;}};
}
export const search=rankMemories;
export const createRetrievalIndex=createRetriever;
