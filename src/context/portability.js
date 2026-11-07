/** Versioned, bounded memory portability without trusting imported scopes. */
import {containsSecret} from '../secrets.js';
export const MEMORY_EXPORT_FORMAT='agentos-context-memory/v1';
const fail=(code,message)=>Object.assign(new Error(message),{code});
const text=(value,max=65536)=>typeof value==='string'&&value.trim()&&value.length<=max?value.trim():null;
const number=value=>typeof value==='number'&&Number.isFinite(value)?value:null;
function safeMetadata(value){if(!value||typeof value!=='object'||Array.isArray(value))return{};try{const encoded=JSON.stringify(value);if(encoded.length>16384)return{};return JSON.parse(encoded);}catch{return{};}}
function publicRecord(row){return{scopeId:row.scopeId,id:row.id,revision:row.revision,content:row.content,kind:row.kind,layer:row.layer,importance:row.importance,expiresAt:row.expiresAt??null,validFrom:row.validFrom??null,validTo:row.validTo??null,lifecycle:row.lifecycle,epistemic:row.epistemic,recordedAt:row.recordedAt??null,source:row.source?{content:row.source.content,kind:row.source.kind,actorRole:row.source.actorRole,complete:row.source.complete,lineageId:row.source.lineageId??null,recordedAt:row.source.recordedAt??null}:null,metadata:safeMetadata(row.metadata)};}
export function exportMemoriesJsonl(rows,options={}){
 // Current-state migration, not revision-chain restore: one latest revision per source id.
 const latest=new Map();
 for(const row of rows){
  const key=String(row.scopeId)+'\0'+String(row.id),previous=latest.get(key);
  if(!previous||Number(row.revision??0)>=Number(previous.revision??0))latest.set(key,row);
 }
 const memories=[...latest.values()].sort((a,b)=>String(a.scopeId).localeCompare(String(b.scopeId))||String(a.id).localeCompare(String(b.id)));
 const header={format:MEMORY_EXPORT_FORMAT,revisionPolicy:'latest-only',exportedAt:options.exportedAt??new Date().toISOString(),count:memories.length};
 return[JSON.stringify(header),...memories.map(row=>JSON.stringify({type:'memory',data:publicRecord(row)}))].join('\n')+'\n';
}
function markdownRecords(input){
 const records=[];let title='general';
 for(const line of input.split(/\r?\n/u)){
  const heading=line.match(/^#{1,6}\s+(.+)$/u);if(heading){title=heading[1].trim().slice(0,200);continue;}
  const item=line.match(/^\s*(?:[-*•]|\d+[.)、])\s+(.+)$/u),content=text(item?.[1]);
  if(content&&!containsSecret(content))records.push({content,kind:/preference|偏好/iu.test(title)?'preference':/decision|决定/iu.test(title)?'decision':/constraint|约束|规则/iu.test(title)?'constraint':'note',layer:'semantic',importance:.6,metadata:{importedTitle:title}});
 }
 return records;
}
function normalizeRecord(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const content=text(value.content);if(!content||containsSecret(content))return null;
 const kind=['fact','decision','preference','constraint','outcome','plan','note'].includes(value.kind)?value.kind:'note';
 const layer=['working','episodic','semantic','procedural'].includes(value.layer)?value.layer:'semantic';
 const lifecycle=['active','candidate','retired'].includes(value.lifecycle)?value.lifecycle:'active';
 const epistemic=['unverified','supported','contested','refuted'].includes(value.epistemic)?value.epistemic:'unverified';
 const importedRevision=Number.isSafeInteger(value.revision)&&value.revision>0?value.revision:null;
 const importedSource=typeof value.id==='string'&&importedRevision!==null?{id:value.id,scopeId:typeof value.scopeId==='string'?value.scopeId:'',revision:importedRevision}:null;
 return{content,kind,layer,lifecycle,epistemic,importance:number(value.importance)??.6,expiresAt:number(value.expiresAt),validFrom:number(value.validFrom),validTo:number(value.validTo),...(importedSource?{importedSource}:{}),metadata:{...safeMetadata(value.metadata),...(typeof value.id==='string'?{importedId:value.id.slice(0,256)}:{}),...(typeof value.scopeId==='string'?{importedScope:value.scopeId.slice(0,256)}:{}),...(importedRevision!==null?{importedRevision}:{})},source:value.source&&typeof value.source==='object'?{content:text(value.source.content,262144)??content,kind:text(value.source.kind,100)??'import',actorRole:'unknown',complete:value.source.complete!==false,lineageId:text(value.source.lineageId,256)??null}:undefined};
}
export function parseMemoryImport(input,options={}){
 if(typeof input!=='string'||!input.trim())throw fail('INVALID_INPUT','导入内容为空');
 const maxBytes=options.maxBytes??8*1024*1024;if(Buffer.byteLength(input,'utf8')>maxBytes)throw fail('LIMIT_EXCEEDED','导入文件过大');
 const records=[],errors=[],trimmed=input.trim();
 if(trimmed.startsWith('[')){
  let parsed;try{parsed=JSON.parse(trimmed);}catch{throw fail('INVALID_INPUT','JSON 格式无效');}
  if(!Array.isArray(parsed))throw fail('INVALID_INPUT','导入必须是数组或 JSONL');
  parsed.forEach((value,index)=>{const row=normalizeRecord(value);if(row)records.push(row);else errors.push({index,code:'INVALID_RECORD'});});
 }else if(trimmed.startsWith('{')){
  const lines=trimmed.split(/\r?\n/u).filter(line=>line.trim());
  lines.forEach((line,index)=>{try{const value=JSON.parse(line);if(value.format&&value.format!==MEMORY_EXPORT_FORMAT)throw fail('INVALID_INPUT','不支持的导出格式');if(value.type==='memory'||value.content){const row=normalizeRecord(value.type==='memory'?value.data:value);if(row)records.push(row);else errors.push({index,code:'INVALID_RECORD'});}}catch(error){if(error.code)throw error;}});
  if(!records.length)records.push(...markdownRecords(input));
 }else records.push(...markdownRecords(input));
 // Old v1 backups may contain every revision. Restore only the latest source revision.
 const latest=new Map();
 for(const record of records){
  const source=record.importedSource;
  if(!source)continue;
  const key=source.scopeId+'\0'+source.id,previous=latest.get(key);
  if(!previous||source.revision>previous.importedSource.revision)latest.set(key,record);
 }
 const current=records.filter(record=>{
  const source=record.importedSource;
  return !source||latest.get(source.scopeId+'\0'+source.id)===record;
 });
 const maxItems=options.maxItems??5000;if(current.length>maxItems)throw fail('LIMIT_EXCEEDED','导入条目过多');
 return{records:current,errors,total:current.length,format:current.length&&trimmed.startsWith('{')?'jsonl':current.length&&trimmed.startsWith('[')?'json':'markdown'};
}
export function planImport(records,existing,options={}){
 const strategy=options.strategy??'skip',byContent=new Map(existing.map(row=>[String(row.content).normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu,' ').trim(),row]));
 return records.map((record,index)=>{
  const key=record.content.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu,' ').trim(),match=byContent.get(key);
  return{index,action:match?strategy==='reinforce'?'reinforce':strategy==='revise'?'revise':'skip':'save',existingId:match?.id,expectedRevision:match?.revision,record};
 });
}
