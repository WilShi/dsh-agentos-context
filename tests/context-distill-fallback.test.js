import test from 'node:test';
import assert from 'node:assert/strict';
import {registerCapture} from '../src/capture.js';

const base={scopeId:'',capturePrompts:true,flushOnCapture:true,distillOnCapture:true,requestTimeoutMs:1000};
const user=(text,id='human-1')=>({id,role:'user',source:{kind:'user'},content:[{type:'text',text}]});
async function run(distiller,text) {
  const rows=[],warnings=[];let handler;
  const ctx={on(_name,fn){handler=fn;return()=>{}},logger:{warn(message){warnings.push(String(message))}}};
  registerCapture(ctx,{captureSource:async(input,opts)=>(rows.push({input,opts}),{id:'memory-1'})},base,{distiller});
  const message=user(text);
  await handler({messages:[message]},async()=>({kind:'enter',messages:[message]}));
  return {rows,warnings};
}

test('thrown distiller failure uses classified local fallback and preserves full source',async()=>{
  const source='请先阅读代码。\nWe decided to use pnpm for this project.';
  const {rows,warnings}=await run({distill:async()=>{throw new Error('offline')}},source);
  assert.equal(rows.length,1);
  assert.equal(rows[0].input.kind,'decision');
  assert.equal(rows[0].input.metadata.distillState,'local-fallback');
  assert.equal(rows[0].input.metadata.distillFailure,'unavailable');
  assert.equal(rows[0].input.metadata.sourceText,source);
  assert.equal(rows[0].opts.captureOrigin.sourceContent,source);
  assert.equal(rows[0].opts.captureOrigin.layer,'semantic');
  assert.ok(warnings.some(message=>message.includes('DISTILL_UNAVAILABLE')));
});

test('invalid distiller output falls back while a successful empty result remains no-op',async()=>{
  const invalid=await run({distill:async()=>null},'我偏好简洁回复。');
  assert.equal(invalid.rows.length,1);
  assert.equal(invalid.rows[0].input.metadata.distillFailure,'invalid');
  const empty=await run({distill:async()=>[]},'我偏好简洁回复。');
  assert.equal(empty.rows.length,0);
  assert.equal(empty.warnings.length,0);
});

test('unstructured failure fallback skips instead of persisting a raw working prompt',async()=>{
  const text='请分析这个仓库并完成所有未完成事项，阅读相关文件后修改实现。'.repeat(10);
  const {rows}=await run({distill:async()=>{throw new Error('offline')}},text);
  assert.equal(rows.length,0);
});

test('secret-shaped model output is rejected without invoking fallback',async()=>{
  const {rows,warnings}=await run({distill:async()=>['token: abcdefghijklmnop']},'请记住一个重要事实。');
  assert.equal(rows.length,0);
  assert.ok(warnings.some(message=>message.includes('SECRET_REJECTED')));
});
