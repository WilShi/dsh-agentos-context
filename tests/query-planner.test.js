import test from 'node:test';
import assert from 'node:assert/strict';
import {QUERY_TYPES,planQuery,classifyQuery,extractEntityHints,extractTimeRange,extractRelationHints,detectMultiHop} from '../src/context/query-planner.js';

const NOW=Date.UTC(2026,10,9,12);
const DAY=86_400_000;
const TODAY=Date.UTC(2026,10,9);

test('current English queries keep historical and disputed retrieval opt-in',()=>{
 const plan=planQuery('What is my current address?',{now:NOW});
 assert.equal(plan.type,QUERY_TYPES.CURRENT);assert.deepEqual(plan.labels,['current']);assert.equal(plan.includeHistorical,false);assert.equal(plan.includeDisputed,false);assert.equal(plan.multiHop,false);
});

test('English historical queries infer an explicit UTC year range',()=>{
 const plan=planQuery('What was my previous address in 2023?',{now:NOW});
 assert.equal(plan.type,'historical');assert.equal(plan.includeHistorical,true);assert.deepEqual(plan.timeRange,{from:Date.UTC(2023,0,1),to:Date.UTC(2024,0,1),source:'in 2023',precision:'year'});
});

test('Chinese disputed queries infer inclusion but explicit false wins',()=>{
 const query='有哪些相互矛盾的说法？';
 assert.equal(classifyQuery(query,{now:NOW}),'disputed');assert.equal(planQuery(query,{now:NOW}).includeDisputed,true);
 const plan=planQuery(query,{now:NOW,includeDisputed:false});assert.equal(plan.type,'disputed');assert.equal(plan.includeDisputed,false);
});

test('includeHistorical explicit override works in both directions',()=>{
 assert.equal(planQuery('以前住在哪里？',{now:NOW}).includeHistorical,true);
 assert.equal(planQuery('以前住在哪里？',{now:NOW,includeHistorical:false}).includeHistorical,false);
 assert.equal(planQuery('现在住在哪里？',{now:NOW,includeHistorical:true}).includeHistorical,true);
 assert.equal(planQuery('今天住在哪里？',{now:NOW}).type,'current');
});

test('procedural queries are separate from inferential and expose technical entities',()=>{
 const english=planQuery('How do I configure OpenAI embeddings?',{now:NOW});assert.equal(english.type,'procedural');assert.ok(english.entityHints.includes('OpenAI'));
 const chinese=planQuery('如何修复 repo-agentos 的配置？',{now:NOW});assert.equal(chinese.type,'procedural');assert.ok(chinese.entityHints.includes('repo-agentos'));
});

test('English and Chinese open-inferential queries are recognized',()=>{
 const english=planQuery('Would Melanie likely prefer a national park?',{now:NOW});assert.equal(english.type,'open-inferential');assert.ok(english.entityHints.includes('Melanie'));
 const chinese=planQuery('张三可能更适合哪份工作？',{now:NOW});assert.equal(chinese.type,'open-inferential');assert.ok(chinese.entityHints.includes('张三'));
});

test('entity hints preserve mixed-case names, quoted names and CJK pairs',()=>{
 assert.deepEqual(extractEntityHints('“agentOS” 与 《DeepSeek Harness》'),['agentOS','DeepSeek Harness']);
 const hints=extractEntityHints('张三和李四的关系是什么？');assert.ok(hints.includes('张三'));assert.ok(hints.includes('李四'));
});

test('relationship and comparison queries are multi-hop',()=>{
 const plan=planQuery('What is the relationship between DeepSeek Harness and Graphiti?',{now:NOW});
 assert.ok(plan.entityHints.includes('DeepSeek Harness'));assert.ok(plan.entityHints.includes('Graphiti'));assert.equal(plan.multiHop,true);assert.ok(plan.relationHints.includes('relationship'));assert.ok(plan.hopCount>=2);
 assert.equal(detectMultiHop('张三和李四的关系是什么？'),true);assert.ok(extractRelationHints('A 和 B 有什么区别？').includes('comparison'));
});

test('chained possession is multi-hop even with one explicit entity',()=>{
 const plan=planQuery("What is Alice's employer's address?",{now:NOW});assert.ok(plan.entityHints.includes('Alice'));assert.equal(plan.multiHop,true);assert.ok(plan.relationHints.includes('employment'));assert.ok(plan.relationHints.includes('location'));
});

test('exact English and Chinese dates use half-open UTC day ranges',()=>{
 assert.deepEqual(extractTimeRange('What happened on May 3, 2024?',NOW),{from:Date.UTC(2024,4,3),to:Date.UTC(2024,4,4),source:'May 3, 2024',precision:'day'});
 assert.deepEqual(extractTimeRange('2024年5月3日发生了什么？',NOW),{from:Date.UTC(2024,4,3),to:Date.UTC(2024,4,4),source:'2024年5月3日',precision:'day'});
 assert.equal(extractTimeRange('2023-02-31',NOW),null);
});

test('relative Chinese ranges and open-ended historical ranges are deterministic',()=>{
 assert.deepEqual(extractTimeRange('最近7天',NOW),{from:TODAY-6*DAY,to:TODAY+DAY,source:'最近7天',precision:'relative-day'});
 assert.deepEqual(extractTimeRange('去年',NOW),{from:Date.UTC(2025,0,1),to:Date.UTC(2026,0,1),source:'去年',precision:'year'});
 assert.deepEqual(extractTimeRange('before 2023',NOW),{from:null,to:Date.UTC(2023,0,1),source:'before 2023',precision:'open-past'});
 assert.deepEqual(extractTimeRange('between 2022 and 2023',NOW),{from:Date.UTC(2022,0,1),to:Date.UTC(2024,0,1),source:'between 2022 and 2023',precision:'year-range'});
});

test('relative weeks use the explicit historical month and date',()=>{
 const before=planQuery('Where was Tim in the week before 16 November 2023?',{now:Date.UTC(2026,10,9)});
 assert.deepEqual([before.timeRange.from,before.timeRange.to],[Date.UTC(2023,10,9),Date.UTC(2023,10,16)]);
 const last=planQuery('Where was Calvin located in the last week of October 2023?',{now:Date.UTC(2026,10,9)});
 assert.deepEqual([last.timeRange.from,last.timeRange.to],[Date.UTC(2023,9,25),Date.UTC(2023,10,1)]);
});

test('planner is pure, deterministic and does not mutate options',()=>{
 const options={now:NOW,includeDisputed:false};const snapshot=structuredClone(options);
 const first=planQuery('Show disputed claims about OpenAI before 2023',options),second=planQuery('Show disputed claims about OpenAI before 2023',options);
 assert.deepEqual(first,second);assert.deepEqual(options,snapshot);assert.equal(first.includeDisputed,false);assert.equal(first.includeHistorical,true);assert.notEqual(first.timeRange,null);
});

test('empty and undated queries have stable defaults',()=>{
 const plan=planQuery('',{now:NOW});assert.equal(plan.type,'current');assert.deepEqual(plan.entityHints,[]);assert.equal(plan.timeRange,null);assert.equal(plan.multiHop,false);assert.equal(plan.hopCount,1);assert.deepEqual(plan.relationHints,[]);
});
