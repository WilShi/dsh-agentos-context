/** Exact endpoint validation and explicit remote-egress consent. */
const DEFAULT_BASES=[];
const fail=()=>Object.assign(new Error('网关地址不在 agentOS context 信任列表中'),{code:'UNTRUSTED_GATEWAY'});
function normalize(value){
 if(typeof value!=='string'||!value.trim())throw fail();
 let url;try{url=new URL(value);}catch{throw fail();}
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw fail();
 return url.href.replace(/\/+$/,'');
}
function mayUsePlainHttp(url){return ['127.0.0.1','localhost','::1','[::1]'].includes(new URL(url).hostname);}
export function trustedGatewayBases(env=process.env){
 const extra=typeof env?.OPENCONTEXT_DSH_TRUSTED_GATEWAY_BASES==='string'
  ?env.OPENCONTEXT_DSH_TRUSTED_GATEWAY_BASES.split(/[;,]/).map(x=>x.trim()).filter(Boolean):[];
 const set=new Set(DEFAULT_BASES);
 for(const value of extra){const normalized=normalize(value);if(new URL(normalized).protocol==='http:'&&!mayUsePlainHttp(normalized))throw fail();set.add(normalized);}
 return set;
}
/**
 * A remote endpoint is trusted either by the legacy process allowlist or by an
 * explicit, persisted user consent (allowRemoteModels). Loopback HTTP is
 * accepted for local model servers; non-loopback plain HTTP is always refused.
 */
export function assertTrustedGatewayBase(value,env=process.env,options={}){
 const normalized=normalize(value),url=new URL(normalized);
 if(url.protocol==='http:'&&!mayUsePlainHttp(url))throw fail();
 if(trustedGatewayBases(env).has(normalized))return normalized;
 if(url.protocol==='https:'&&options.allowRemote===true)return normalized;
 if(url.protocol==='http:'&&mayUsePlainHttp(url)&&options.allowLocal===true)return normalized;
 throw fail();
}
export function buildOpenAiEmbeddingEndpoint(base){
 const normalized=new URL(base).href.replace(/\/+$/,'');
 if(normalized.endsWith('/embeddings'))return normalized;
 return normalized.endsWith('/v1')?normalized+'/embeddings':normalized+'/v1/embeddings';
}
export function isLoopbackGateway(value){
 try{return mayUsePlainHttp(new URL(normalize(value)));}catch{return false;}
}
