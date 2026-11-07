/** Bounded, content-free retrieval and injection telemetry. */
export function estimateTokens(text){let ascii=0,other=0;for(const char of String(text??'')){if((char.codePointAt(0)??0)<128)ascii++;else other++;}return Math.max(1,Math.ceil(ascii/4+other*1.15));}
const percentile=(values,p)=>{if(!values.length)return 0;const sorted=[...values].sort((a,b)=>a-b);return sorted[Math.min(sorted.length-1,Math.max(0,Math.ceil(sorted.length*p)-1))];};
export function createObservability(options={}){
 const capacity=options.capacity??500,now=options.now??(()=>Date.now()),searches=[],channels=new Map(),injections={count:0,items:0,tokens:0,truncated:0},captures=new Map(),vectorErrors=new Map();
 let zeroHits=0;
 return{
  recordSearch(input={}){const latency=Math.max(0,Number(input.latencyMs)||0);searches.push({at:now(),latencyMs:latency,hits:Math.max(0,input.hitCount??0),channels:[...new Set(input.channels??[])]});if(searches.length>capacity)searches.splice(0,searches.length-capacity);if(!input.hitCount)zeroHits++;for(const mode of input.channels??[])channels.set(mode,(channels.get(mode)??0)+1);},
  recordInjection(input={}){injections.count++;injections.items+=Math.max(0,input.items??0);injections.tokens+=Math.max(0,input.tokens??0);if(input.truncated)injections.truncated++;},
  recordCapture(input={}){const key=String(input.state??'unknown');captures.set(key,(captures.get(key)??0)+1);},
  recordVectorError(code){const key=String(code??'VECTOR_UNAVAILABLE');vectorErrors.set(key,(vectorErrors.get(key)??0)+1);},
  snapshot(){const latencies=searches.map(x=>x.latencyMs),hits=searches.reduce((n,x)=>n+x.hits,0),windowZeroHits=searches.filter(x=>x.hits===0).length,windowChannels=new Map();for(const row of searches)for(const mode of row.channels)windowChannels.set(mode,(windowChannels.get(mode)??0)+1);return{searches:{count:searches.length,zeroHits:windowZeroHits,zeroHitRate:searches.length?windowZeroHits/searches.length:0,hits,latencyMs:{p50:percentile(latencies,.5),p95:percentile(latencies,.95),max:Math.max(0,...latencies)}},channels:Object.fromEntries([...windowChannels].sort((a,b)=>b[1]-a[1])),injections:{...injections,averageTokens:injections.count?injections.tokens/injections.count:0},captures:Object.fromEntries(captures),vectorErrors:Object.fromEntries(vectorErrors),window:capacity,generatedAt:now()};},
  reset(){searches.length=0;channels.clear();zeroHits=0;injections.count=0;injections.items=0;injections.tokens=0;injections.truncated=0;captures.clear();vectorErrors.clear();},
 };
}
