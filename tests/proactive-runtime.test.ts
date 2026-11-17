import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {draftProactive,parseProactive,proactivePreference} from '../src/proactive-runtime.js';
import type {CodexRunOptions,CodexRunResult} from '../src/codex/bridge.js';
import type {ProactiveAttempt} from '../src/proactive.js';
const response=(replyText:string):CodexRunResult=>({replyText,commands:[],fileChanges:[],inputTokens:10,outputTokens:3});
const options:CodexRunOptions={cwd:'/tmp',mode:'plan',profile:'companion',prompt:'selected private evidence only',ephemeral:true,developerInstructions:'当前V2',conversation:{accountId:'a',peerId:'p',messageIds:[]}};
const approve=(draft:CodexRunResult):CodexRunResult=>({...draft,characterReview:{status:'approved',model:'fixture',checks:1,elapsedMs:1,issues:[],inputTokens:4,outputTokens:2,approvedReplyHash:createHash('sha256').update(draft.replyText).digest('hex')}});
test('quiet is explicit, uses one generation and no review or invented input',async()=>{
  let calls=0;const changes:Partial<ProactiveAttempt>[]=[];
  const text=await draftProactive(options,{} as any,{run:async call=>{calls++;assert.equal(call.ephemeral,true);assert.equal(call.conversation,undefined);
    assert.match(call.developerInstructions!,/当前V2/);assert.match(call.baseInstructions!,/不是新收到/);
    return response('{"should_reply":false,"text":"","reason":"暂时没想说的"}');},review:async()=>{throw Error('must not review quiet');},checkpoint:()=>{},save:v=>changes.push(v)});
  assert.equal(text,undefined);assert.equal(calls,1);assert.equal(changes.at(-1)?.status,'quiet');
});
test('normal proactive text has a bound approval and accounted usage without committing relationships',async()=>{
  const changes:Partial<ProactiveAttempt>[]=[];let reviews=0;
  const text=await draftProactive(options,{} as any,{run:async()=>response('{"should_reply":true,"text":"刚想起你之前说的那件事了","reason":"接续近况"}'),
    review:async (call,draft)=>{reviews++;assert.deepEqual(call.conversation?.messageIds,[]);assert.match(call.prompt,/没有新增用户输入/);assert.equal(draft.characterUpdate,undefined);return approve(draft);},
    checkpoint:()=>{},save:v=>changes.push(v)});
  assert.equal(reviews,1);assert.equal(text,'刚想起你之前说的那件事了');assert.deepEqual(changes.at(-1)?.usage,{inputTokens:14,outputTokens:5,cachedInputTokens:0});
});
test('cancellation before review and unapproved or changed state never become outgoing text',async()=>{
  let reviews=0;
  const hooks={run:async()=>response('{"should_reply":true,"text":"想聊两句","reason":"想起熟人"}'),review:async (_:CodexRunOptions,draft:CodexRunResult)=>{reviews++;return draft;},checkpoint:()=>{throw Error('new message');},save:()=>{}};
  await assert.rejects(draftProactive(options,{} as any,hooks),/new message/);assert.equal(reviews,0);
  await assert.rejects(draftProactive(options,{} as any,{...hooks,checkpoint:()=>{}}),/did not approve/);
});
test('invalid silent payload and material markers fail; opt-out must be the recipients own direct message',()=>{
  for(const payload of ['{}','{"should_reply":false,"text":"still sending","reason":"x"}','{"should_reply":true,"text":"[[ASSET:1]]","reason":"x"}'])assert.throws(()=>parseProactive(payload));
  assert.equal(proactivePreference('以后不要主动找我。'),false);assert.equal(proactivePreference('你可以主动给我发消息'),true);
  assert.equal(proactivePreference('他说：不要主动找我'),undefined);assert.equal(proactivePreference('以后不要主动找小明'),undefined);
});
