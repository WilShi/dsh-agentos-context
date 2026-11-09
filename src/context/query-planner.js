/** Deterministic, model-free bilingual query planning. All times are UTC and ranges are half-open. */
export const QUERY_TYPES=Object.freeze({CURRENT:'current',HISTORICAL:'historical',DISPUTED:'disputed',PROCEDURAL:'procedural',OPEN_INFERENTIAL:'open-inferential'});
const DAY=86_400_000;
const DISPUTED=/\b(?:disputed?|contested|refuted|conflicting|contradictory|contradictions?|disagreements?)\b|争议|冲突|矛盾|反驳|不同说法|不一致/iu;
const HISTORICAL=/\b(?:previous(?:ly)?|former(?:ly)?|used\s+to|yesterday|earlier|before|last\s+(?:year|month|week)|in\s+(?:19|20)\d{2}|during\s+(?:19|20)\d{2}|did|was|were|had)\b|曾经|之前|以前|过去|去年|昨天|上月|上个月|上周|当时|旧的|原先|历史上/iu;
const PROCEDURAL=/\b(?:how\s+(?:do|can|to)|steps?\s+to|procedure|tutorial|guide|configure|install|debug|troubleshoot|fix)\b|如何|怎么|步骤|流程|教程|配置|安装|调试|修复|操作指南/iu;
const INFERENTIAL=/\b(?:would|might|could|likely|potentially|suspected|nickname|challenges?|advice|appropriate|infer|suggest|recommend|prefer)\b|可能|会不会|应该|适合|建议|推测|推断|判断|昵称|挑战|倾向|更感兴趣|哪份|哪种/iu;
const CONNECTOR=/\b(?:and|or|versus|vs\.?|between|with)\b|和|与|跟|以及|分别|之间/iu;
const MONTHS={january:0,february:1,march:2,april:3,may:4,june:5,july:6,august:7,september:8,october:9,november:10,december:11};
const ENTITY_STOP=new Set(['a','an','and','are','as','at','be','by','can','could','did','do','does','for','from','had','has','have','how','if','in','into','is','it','may','might','of','on','or','should','that','the','their','them','there','these','they','this','those','to','was','were','what','when','where','which','who','why','will','with','would','current','currently','previous','previously','today','yesterday','please','tell','show','give','would','likely','potentially','suspected','nickname','challenges','between','relationship','compare','versus','vs']);
const HAN_STOP=new Set(['我','我们','你','您','你们','他','她','它','他们','她们','它们','自己','当前','目前','现在','曾经','之前','以前','过去','什么','哪里','哪个','哪些','如何','怎么','为什么','请问','告诉','知道','关系','地址','公司','可能','应该','适合','建议','昵称','挑战','今年','去年','昨天','今天','明天']);
const clean=value=>String(value??'').normalize('NFKC').replace(/^[\s,.;:!?，。；：！？、'"“”‘’()（）\[\]{}<>《》]+|[\s,.;:!?，。；：！？、'"“”‘’()（）\[\]{}<>《》]+$/gu,'').trim();
function entityValue(value){
 let text=clean(value).replace(/^(?:the|a|an)\s+/iu,'').replace(/^(?:请问|请帮我|帮我|告诉我|我想知道|你知道|关于|查一下)/u,'');
 if(/(?:'|’)s$/iu.test(text))text=text.slice(0,-2);
 const words=text.split(/\s+/u);while(words.length>1&&ENTITY_STOP.has(words[0].toLocaleLowerCase()))words.shift();
 return clean(words.join(' '));
}
function epoch(now){const value=now instanceof Date?now.getTime():Number(now??0);return Number.isFinite(value)?value:0;}
function range(from,to,source,precision){if(from===null&&to===null)return null;if(from!==null&&to!==null&&to<=from)return null;return{from,to,source,precision};}
function yearRange(year,source){const y=Number(year);if(y<1000||y>9999)return null;return range(Date.UTC(y,0,1),Date.UTC(y+1,0,1),source,'year');}
function monthRange(year,month,source){const y=Number(year),m=Number(month)-1;if(y<1000||y>9999||m<0||m>11)return null;return range(Date.UTC(y,m,1),Date.UTC(y,m+1,1),source,'month');}
function dayRange(year,month,day,source){const y=Number(year),m=Number(month)-1,d=Number(day),at=Date.UTC(y,m,d);const date=new Date(at);if(y<1000||y>9999||date.getUTCFullYear()!==y||date.getUTCMonth()!==m||date.getUTCDate()!==d)return null;return range(at,at+DAY,source,'day');}
function dayFloor(at){const d=new Date(at);return Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate());}

/** Return {from,to,source,precision}; either boundary may be null for an open range. */
export function extractTimeRange(query,now=0){
 const raw=String(query??'').normalize('NFKC'),text=raw.toLocaleLowerCase(),at=epoch(now),today=dayFloor(at),date=new Date(today),y=date.getUTCFullYear(),m=date.getUTCMonth();
 let match;
 if((match=raw.match(/\bweek\s+before\s+(\d{1,2})\s+(january|february|march|april|may|june|july|august|september|october|november|december)\s+((?:19|20)\d{2})\b/iu))){const end=dayRange(Number(match[3]),MONTHS[match[2].toLocaleLowerCase()]+1,Number(match[1]),match[0]);return range(end.from-7*DAY,end.from,match[0],'week-before');}
 if((match=raw.match(/\blast\s+week\s+of\s+(january|february|march|april|may|june|july|august|september|october|november|december)\s+((?:19|20)\d{2})\b/iu))){const last=Date.UTC(Number(match[2]),MONTHS[match[1].toLocaleLowerCase()]+1,0);return range(last-6*DAY,last+DAY,match[0],'last-week-of-month');}
 if((match=raw.match(/(?:最近|过去)(\d{1,4})天/u))||(match=raw.match(/\b(?:past|last)\s+(\d{1,4})\s+days?\b/iu))){const days=Math.max(1,Math.min(3660,Number(match[1])));return range(today-(days-1)*DAY,today+DAY,match[0],'relative-day');}
 if(/\bbetween\s+((?:19|20)\d{2})\s+and\s+((?:19|20)\d{2})\b/iu.test(raw)){match=raw.match(/\bbetween\s+((?:19|20)\d{2})\s+and\s+((?:19|20)\d{2})\b/iu);return range(Date.UTC(Number(match[1]),0,1),Date.UTC(Number(match[2])+1,0,1),match[0],'year-range');}
 if((match=raw.match(/((?:19|20)\d{2})年?\s*(?:至|到|—|–)\s*((?:19|20)\d{2})年/u)))return range(Date.UTC(Number(match[1]),0,1),Date.UTC(Number(match[2])+1,0,1),match[0],'year-range');
 if((match=raw.match(/\bbefore\s+((?:19|20)\d{2})\b/iu))||(match=raw.match(/((?:19|20)\d{2})\s*年(?:之前|以前)/u)))return range(null,Date.UTC(Number(match[1]),0,1),match[0],'open-past');
 if((match=raw.match(/\b(?:after|since)\s+((?:19|20)\d{2})\b/iu))){const start=Date.UTC(Number(match[1])+(match[0].toLocaleLowerCase().startsWith('after')?1:0),0,1);return range(start,null,match[0],'open-future');}
 if(/昨天|yesterday/iu.test(raw))return range(today-DAY,today,raw.match(/昨天|yesterday/iu)[0],'day');
 if(/今天|today/iu.test(raw))return range(today,today+DAY,raw.match(/今天|today/iu)[0],'day');
 if(/去年|last\s+year/iu.test(raw))return range(Date.UTC(y-1,0,1),Date.UTC(y,0,1),raw.match(/去年|last\s+year/iu)[0],'year');
 if(/今年|this\s+year/iu.test(raw))return range(Date.UTC(y,0,1),Date.UTC(y+1,0,1),raw.match(/今年|this\s+year/iu)[0],'year');
 if(/上个月|上月|last\s+month/iu.test(raw))return range(Date.UTC(y,m-1,1),Date.UTC(y,m,1),raw.match(/上个月|上月|last\s+month/iu)[0],'month');
 if(/上周|last\s+week/iu.test(raw)){const monday=today-((date.getUTCDay()+6)%7)*DAY;return range(monday-7*DAY,monday,raw.match(/上周|last\s+week/iu)[0],'week');}
 if((match=raw.match(/\b((?:19|20)\d{2})-(\d{2})-(\d{2})\b/u)))return dayRange(match[1],match[2],match[3],match[0]);
 if((match=raw.match(/((?:19|20)\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})[日号]/u)))return dayRange(match[1],match[2],match[3],match[0]);
 if((match=raw.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2}),?\s+((?:19|20)\d{2})\b/iu)))return dayRange(match[3],MONTHS[match[1].toLocaleLowerCase()]+1,match[2],match[0]);
 if((match=raw.match(/((?:19|20)\d{2})\s*年\s*(\d{1,2})\s*月/u)))return monthRange(match[1],match[2],match[0]);
 if((match=raw.match(/\b((?:19|20)\d{2})-(\d{2})\b/u)))return monthRange(match[1],match[2],match[0]);
 if((match=raw.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+((?:19|20)\d{2})\b/iu)))return monthRange(match[2],MONTHS[match[1].toLocaleLowerCase()]+1,match[0]);
 if((match=raw.match(/\b(?:in|during)\s+((?:19|20)\d{2})\b/iu))||(match=raw.match(/((?:19|20)\d{2})\s*年/u)))return yearRange(match[1],match[0]);
 return null;
}

/** Conservative surface-level entity hints; no model or dictionary lookup is performed. */
export function extractEntityHints(query){
 const raw=String(query??'').normalize('NFKC'),result=[],seen=new Set();
 const add=value=>{const text=entityValue(value);if(!text||text.length>80||text.length<2)return;const key=text.toLocaleLowerCase();if(ENTITY_STOP.has(key)||HAN_STOP.has(text)||seen.has(key)||/[和与跟]/u.test(text))return;if(/^\d+(?:[.:_-]\d+)?$/u.test(text))return;seen.add(key);result.push(text);};
 for(const match of raw.matchAll(/"([^"]+)"|“([^”]+)”|《([^》]+)》|「([^」]+)」/gu))add(match.slice(1).find(value=>value!==undefined));
 for(const match of raw.matchAll(/([\p{Script=Han}]{2,16}?)(?:和|与|跟)([\p{Script=Han}]{2,16}?)(?=的?(?:关系|区别|差异|联系|距离|比较))/gu)){add(match[1]);add(match[2]);}
 for(const match of raw.matchAll(/([\p{Script=Han}]{2,16})的/gu))add(match[1]);
 for(const match of raw.matchAll(/^(?:请问|我想知道|你认为)?([\p{Script=Han}]{2,6}?)(?=可能|会|更|适合|倾向|喜欢|想|应该)/gu))add(match[1]);
 for(const match of raw.matchAll(/\b[A-Z][A-Za-z0-9_.-]*(?:\s+[A-Z][A-Za-z0-9_.-]*){0,4}/gu))add(match[0]);
 for(const match of raw.matchAll(/\b[a-z]+[A-Z][A-Za-z0-9]*\b/gu))add(match[0]);
 for(const match of raw.matchAll(/\b(?=[A-Za-z0-9_.-]*[A-Za-z])(?=[A-Za-z0-9_.-]*\d)[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*\b/gu))add(match[0]);
 for(const match of raw.matchAll(/\b[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)+\b/gu))add(match[0]);
 return result.slice(0,12);
}

const RELATIONS=[
 ['comparison',/\b(?:compare|comparison|versus|vs\.?|difference)\b|区别|差异|比较|相比/iu],
 ['relationship',/\b(?:relationship|related|between|connection)\b|关系|关联|联系|之间/iu],
 ['employment',/\b(?:employer|employee|works?\s+(?:at|for)|job|company)\b|任职|就职|工作|雇主|公司/iu],
 ['ownership',/\b(?:owner|owns?|belongs?|director|author)\b|拥有|属于|作者|导演/iu],
 ['location',/\b(?:located|location|address|lives?|born)\b|来自|位于|地址|出生|住在/iu],
 ['social',/\b(?:friend|colleague|spouse|partner|married)\b|朋友|同事|配偶|结婚/iu],
 ['family',/\b(?:father|mother|parent|sibling)\b|父亲|母亲|父母|兄弟|姐妹/iu],
 ['causal',/\b(?:because|cause|reason|why)\b|原因|为什么|导致/iu],
 ['sequence',/\b(?:then|after|before|via|through)\b|之后|通过|经由|先.*再/iu],
 ['temporal',/\b(?:when|date|time)\b|何时|什么时候|时间/iu],
];
export function extractRelationHints(query){const raw=String(query??'').normalize('NFKC');return RELATIONS.filter(([,pattern])=>pattern.test(raw)).map(([name])=>name);}

/** True for relational comparisons, chained possession, or explicit via/through traversal. */
export function detectMultiHop(query,entityHints=extractEntityHints(query)){
 const raw=String(query??'').normalize('NFKC'),entities=Array.isArray(entityHints)?entityHints:[],relations=extractRelationHints(raw);
 if(/(?:'|’)s\b[^?？]*(?:'|’)s\b/u.test(raw)||/的[^。？！?]*的/u.test(raw))return true;
 if(entities.length&&/\b(?:via|through|friend\s+of|employer\s+of|owner\s+of|director\s+of)\b|通过|经由|介绍|的朋友|的公司|的老板|的作者|的父亲|的母亲/iu.test(raw))return true;
 return entities.length>=2&&(relations.length>0||CONNECTOR.test(raw));
}

function labelsFor(raw,timeRange,now){
 const labels=[];
 if(DISPUTED.test(raw))labels.push(QUERY_TYPES.DISPUTED);
 if(HISTORICAL.test(raw)||(timeRange?.to!==null&&timeRange?.to!==undefined&&timeRange.to<=epoch(now)&&!/(?:今天|today|今年|this\s+year)/iu.test(raw)))labels.push(QUERY_TYPES.HISTORICAL);
 if(PROCEDURAL.test(raw))labels.push(QUERY_TYPES.PROCEDURAL);
 if(INFERENTIAL.test(raw))labels.push(QUERY_TYPES.OPEN_INFERENTIAL);
 if(!labels.length)labels.push(QUERY_TYPES.CURRENT);
 return labels;
}
export function classifyQuery(query,options={}){const raw=String(query??'').normalize('NFKC').trim();return labelsFor(raw,extractTimeRange(raw,options.now??0),options.now??0)[0];}

/**
 * Plan one query. Boolean options override inference in both directions.
 * Default now=0 keeps relative-date planning deterministic; callers should inject current epoch ms.
 */
export function planQuery(query,options={}){
 const raw=String(query??'').normalize('NFKC').trim(),normalizedQuery=raw.toLocaleLowerCase().replace(/\s+/gu,' '),now=options.now??0,timeRange=extractTimeRange(raw,now),labels=labelsFor(raw,timeRange,now),entityHints=extractEntityHints(raw),relationHints=extractRelationHints(raw),multiHop=detectMultiHop(raw,entityHints);
 const includeDisputed=typeof options.includeDisputed==='boolean'?options.includeDisputed:labels.includes(QUERY_TYPES.DISPUTED);
 const includeHistorical=typeof options.includeHistorical==='boolean'?options.includeHistorical:labels.includes(QUERY_TYPES.HISTORICAL);
 return{query:raw,normalizedQuery,type:labels[0],labels,entityHints,timeRange,multiHop,hopCount:multiHop?Math.min(4,Math.max(2,relationHints.length,entityHints.length-1)):1,relationHints,includeDisputed,includeHistorical};
}
