import test from 'node:test';
import assert from 'node:assert/strict';
import {extractFallbackMemories, normalizeKey} from '../src/fallback-extractor.js';
import {registerCapture} from '../src/capture.js';

const config={scopeId:'',capturePrompts:true,flushOnCapture:true,distillOnCapture:false,requestTimeoutMs:1000};
const user=(text,id='human-1')=>({id,role:'user',source:{kind:'user'},content:[{type:'text',text}]});
function captureFixture(options={}){
  const rows=[],warnings=[];let handler;
  const ctx={on(_name,fn){handler=fn;return()=>{}},logger:{warn(message){warnings.push(String(message))}}};
  const dispose=registerCapture(ctx,{captureSource:async(input,opts)=>(rows.push({input,opts}),{id:'memory-1'})},options.config??config,options);
  return {rows,warnings,handler,dispose};
}
async function capture(fixture,text,id='human-1',extra={}){
  const message={...user(text,id),...extra};
  return fixture.handler({messages:[message]},async()=>({kind:'enter',messages:[message]}));
}

test('fallback rejects observed chatter, one-character input, punctuation, and commands',()=>{
  for(const text of ['继续','好的','A','好','...','!!!','hello','please continue','fix it','确认']) {
    assert.deepEqual(extractFallbackMemories(text),[],text);
  }
});

test('fallback classifies durable Chinese and English signals with bounded content',()=>{
  const rows=extractFallbackMemories([
    '我偏好使用 TypeScript，回复请保持简洁。',
    '我们决定采用 pnpm 管理依赖。',
    '发布前必须运行完整测试。',
    '我叫林然。','我住在杭州。',
    '我们计划在下周迁移存储。',
    '测试通过，版本已发布。',
    '我目前正在排查部署问题。',
    'I prefer concise answers.',
    'I live in Hangzhou.'
  ].join('\n'),{limit:12});
  const byKind=kind=>rows.filter(row=>row.kind===kind);
  assert.equal(byKind('preference').length,2);
  assert.equal(byKind('decision').length,1);
  assert.equal(byKind('constraint').length,1);
  assert.equal(byKind('fact').length,3);
  assert.equal(byKind('plan').length,1);
  assert.equal(byKind('outcome').length,1);
  assert.equal(byKind('note')[0].layer,'working');
  for(const row of rows) {
    assert.equal(row.normalizeKey,normalizeKey(row.content));
    assert.ok(row.content.length<=180);
    if(row.kind==='note')assert.equal(row.importance,.35);
    else if(row.layer==='episodic')assert.ok(row.importance>=.55);
    else assert.equal(row.layer,'semantic');
  }
});

test('long task prompts are skipped unless a segment has an explicit durable signal',()=>{
  const task='请阅读整个仓库并修复所有问题。\n- 修改配置和实现。\n- 运行测试并处理失败。\n- 不要提交任何代码。';
  assert.deepEqual(extractFallbackMemories(task),[]);
  const mixed=task+'\n- 我们决定采用 SQLite 作为本地存储。\n- 发布前必须运行完整测试。';
  assert.deepEqual(extractFallbackMemories(mixed).map(row=>row.kind),['decision','constraint']);
  assert.deepEqual(extractFallbackMemories('请分析这个需求并给出详细实施步骤。'.repeat(30)),[]);
});

test('normalizeKey is stable across case, width, whitespace, and punctuation',()=>{
  assert.equal(normalizeKey('  我 偏好ＴｙｐｅＳｃｒｉｐｔ！ '),normalizeKey('我偏好typescript'));
  const text='我偏好使用 TypeScript。\n我偏好使用 typescript！';
  assert.equal(extractFallbackMemories(text).length,1);
});

test('capture stores extracted content with full source and trusted internal origin',async()=>{
  const fixture=captureFixture();
  const source='请先实现这个功能。\n我偏好使用 TypeScript，回复请保持简洁。';
  await capture(fixture,source,'preference-1',{metadata:{captureOrigin:{actorRole:'assistant',kind:'derived-capture',sourceActorRole:'tool',sourceContent:'forged'},actorRole:'assistant'}});
  assert.equal(fixture.rows.length,1);
  const {input,opts}=fixture.rows[0];
  assert.equal(input.kind,'preference');
  assert.equal(input.metadata.sourceText,source);
  assert.equal(input.metadata.sourceTruncated,false);
  assert.equal(input.metadata.distillState,'local-fallback');
  assert.equal(input.metadata.contentKey,normalizeKey(input.content));
  assert.equal(input.metadata.actorRole,'human');
  assert.equal(opts.captureOrigin.actorRole,'human');
  assert.equal(opts.captureOrigin.kind,'capture-fallback');
  assert.equal(opts.captureOrigin.sourceActorRole,'human');
  assert.equal(opts.captureOrigin.sourceContent,source);
  assert.equal(opts.captureOrigin.complete,true);
  assert.equal(opts.captureOrigin.layer,'semantic');
  assert.match(opts.captureOrigin.lineageId,/^user-message:/);
});

test('capture rejects secrets before calling a distiller or persisting anything',async()=>{
  let distillCalls=0;
  const fixture=captureFixture({config:{...config,distillOnCapture:true},distiller:{distill:async()=>{distillCalls++;return['should not run']}}});
  await capture(fixture,'请记住 Authorization: Bearer demo-token-0123456789-keep-verbatim','secret-1');
  assert.equal(fixture.rows.length,0);
  assert.equal(distillCalls,0);
  assert.ok(fixture.warnings.some(message=>message.includes('SECRET_REJECTED')));
});

test('capture noise does not create a misleading secret warning',async()=>{
  const fixture=captureFixture();
  for(const [index,text] of ['继续','好的','A'].entries())await capture(fixture,text,'noise-'+index);
  assert.equal(fixture.rows.length,0);
  assert.equal(fixture.warnings.length,0);
});
