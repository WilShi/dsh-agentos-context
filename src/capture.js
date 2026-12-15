/** Capture only runtime-attributed human input, not role=user plugin or agent messages. */
import {createHash} from 'node:crypto';
import {humanMessageRows,sessionIdentity} from './context-origin.js';
import {containsSecret} from './secrets.js';
import {evaluateContentForMemory} from './context/content-trust.ts';
import {extractFallbackMemories,extractFallbackOntology} from './fallback-extractor.js';
import {normalizeDistilledEnvelope,normalizeMemoryRecord} from './context/memory-record.js';
export function registerCapture(ctx,backend,config,options={}){
 const distiller=options.distiller??null;let disposed=false,queued=0,tail=Promise.resolve();
 const seen=new Set();const abort=new AbortController();const warnings=new Set();
 const warn=code=>{if(!warnings.has(code)){warnings.add(code);ctx.logger.warn('[agentOS context] capture '+code);}};
 const off=ctx.on('agent/pre-step',async(payload,next)=>{
  const decision=await next();
  if(disposed||!config.capturePrompts||decision?.kind!=='enter'||payload?.signal?.aborted)return decision;
  const {sessionId,scopeId}=sessionIdentity(payload,config);
  const rows=humanMessageRows(decision.messages);
  if(!rows.length)return decision;
  if(queued>=64){warn('QUEUE_LIMIT');return decision;}
  const fresh=rows.filter(row=>{const key=sessionId+':'+(row.id||createHash('sha256').update(row.text).digest('hex'));if(seen.has(key))return false;seen.add(key);row.key=key;return true;});
  if(!fresh.length)return decision;
  queued++;
  const job=tail.then(async()=>{
   for(const row of fresh){
    if(disposed||abort.signal.aborted)break;
    const text=row.text.slice(0,32768);
    // Automatic capture never persists or forwards credential-shaped content.
    // The pattern set is conservative; a false positive only skips one capture.
    if(containsSecret(text)){warn('SECRET_REJECTED');continue;}
    const contentTrust=evaluateContentForMemory({origin:'user',actorRole:'human',text});
    let entries=null,ontology=null,fallbackReason='';
    const localFallback=()=>extractFallbackMemories(text).map(item=>normalizeMemoryRecord({...item,distilled:false,derived:false,localFallback:true,fallbackReason},text));
    if(distiller&&config.distillOnCapture){
     try{
      if(typeof distiller.distillEnvelope==='function'){
       const envelope=await distiller.distillEnvelope(text);if(envelope){const normalized=normalizeDistilledEnvelope(envelope,text);entries=normalized.memories.map(x=>({...x,distilled:true}));ontology={entities:normalized.entities,relations:normalized.relations};}
      }else if(typeof distiller.distillStructured==='function'){
       const facts=await distiller.distillStructured(text);if(Array.isArray(facts))entries=facts.filter(x=>x&&typeof x.content==='string'&&x.content.trim()).slice(0,12).map(x=>({content:x.content,kind:x.kind,layer:x.layer,importance:x.importance,distilled:true}));
      }else{
       const facts=await distiller.distill(text);if(Array.isArray(facts))entries=facts.filter(x=>typeof x==='string'&&x.trim()).slice(0,12).map(content=>({content,distilled:true}));
      }
     }
     catch{warn('DISTILL_UNAVAILABLE');fallbackReason='unavailable';}
     // A successful empty result is an intentional chatter/no-op decision.
     if(entries===null){if(!fallbackReason)warn('DISTILL_INVALID');fallbackReason=fallbackReason||'invalid';entries=localFallback();}
    }else entries=localFallback();
    if(!ontology)ontology=extractFallbackOntology(text);
    // Distillation can echo a credential the raw-text check did not see
    // (assembled across lines). Drop such entries before they reach storage.
    const beforeSecretFilter=entries.length;
    entries=entries.filter(entry=>!containsSecret(String(entry?.content??'')) && (entry.kind!=='preference'||contentTrust.preferenceEligible));
    if(!entries.length){if(beforeSecretFilter)warn('SECRET_REJECTED');continue;}
    let sourceMemoryId=null;
    for(const item of entries){
     if(disposed||abort.signal.aborted)continue;
     const sourceText=item.distilled?text.slice(0,2000):text;
     try{
      const saved=await backend.captureSource({content:item.content,kind:item.kind,sourceType:item.distilled?'insight':'user_input',metadata:{sessionId,scopeId,sourceMessageId:row.id||null,captureId:row.key,actorRole:item.distilled?'assistant':'human',authorityKind:item.distilled?'derived':'direct-human',sourceActorRole:'human',sourceText,sourceTruncated:sourceText.length<row.text.length,lineageId:'user-message:'+row.key,evidence:item.evidence,confidence:item.confidence,language:item.language,schemaVersion:item.schemaVersion,derived:item.derived===true,...(item.validityError?{validityError:item.validityError}:{}),...(item.distilled?{distilledFrom:'capture'}:{}),...(item.localFallback?{distillState:'local-fallback',contentKey:item.normalizeKey}:{}),...(item.fallbackReason?{distillFailure:item.fallbackReason}:{})},validFrom:item.validFrom,validTo:item.validTo,scopeId,userId:scopeId},{timeoutMs:config.requestTimeoutMs,signal:abort.signal,captureOrigin:{actorRole:item.distilled?'assistant':'human',kind:item.distilled?'derived-capture':'capture-fallback',sourceActorRole:'human',sourceContent:sourceText,complete:sourceText.length===row.text.length,lineageId:'user-message:'+row.key,layer:item.layer,importance:item.importance,lifecycle:item.lifecycle}});
      if(!sourceMemoryId&&typeof saved?.id==='string')sourceMemoryId=saved.id;
     }catch(error){warn(error?.code??'WRITE_UNAVAILABLE');}
    }
    if(config.ontologyEnabled!==false&&sourceMemoryId&&ontology&&(ontology.entities.length||ontology.relations.length)&&typeof backend.captureOntologyCandidates==='function'){
     try{await backend.captureOntologyCandidates({scopeId,sourceMemoryId,...ontology},{timeoutMs:config.requestTimeoutMs,signal:abort.signal});}
     catch(error){warn(error?.code??'ONTOLOGY_UNAVAILABLE');}
    }
   }
  }).catch(()=>warn('QUEUE_ERROR')).finally(()=>{queued--;while(seen.size>2048)seen.delete(seen.values().next().value);});
  tail=job;
  if(config.flushOnCapture)await job;
  return decision;
 });
 return async()=>{disposed=true;abort.abort();off();await tail;};
}
