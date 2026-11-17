import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {CodexRunOptions,CodexRunResult} from '../src/codex/bridge.js';
const root=mkdtempSync(join(tmpdir(),'reply-speed-'));
process.env.WCB_DATA_DIR=root;
delete process.env.WCB_CODEX_RUNTIME_SOCKET;
const {activeConversationDecision}=await import('../src/reply-decision.js');
const {compactReviewContext,reviewLifeEvidence}=await import('../src/review-evidence.js');
const {factualDecision}=await import('../src/fact-review.js');
const {createConversationStore}=await import('../src/conversation.js');
const {createMemoryStore}=await import('../src/memory.js');
const {runConversationTurn}=await import('../src/chat-retry.js');
const {hasCharacterApproval}=await import('../src/character-review.js');
test.after(()=>rmSync(root,{recursive:true,force:true}));
const response=(replyText:string):CodexRunResult=>({replyText,commands:[],fileChanges:[]});

test('fresh private first contact bypasses M0 without requiring a previous receipt',()=>{
  const now=Date.now();
  const options:CodexRunOptions={cwd:root,mode:'plan',prompt:'你好',conversation:{accountId:'a',peerId:'alice',messageIds:['new']}};
  const row:any={seq:2,id:'new',direction:'in',profile:'companion',at:now-1000,payload:{}};
  const report=activeConversationDecision(options,[row],now);
  assert.equal(report?.bypassed,true);assert.equal(report?.reason,'direct');assert.equal(report?.inputTokens,0);
  for(const changed of [[],[{...row,at:now-300001}],[{...row,at:now+2000}],
    [{...row,id:'other'}],[{...row,direction:'out'}],[{...row,profile:'work'}]])
    assert.equal(activeConversationDecision(options,changed,now),undefined);
  assert.equal(activeConversationDecision({...options,conversation:{...options.conversation!,after:2}},[row],now),undefined);
  assert.equal(activeConversationDecision({...options,signal:AbortSignal.abort()},[row],now),undefined);
});

test('native direct interactions bypass M0 for new group participants; ambient text never does',()=>{
  const now=Date.now(),room='group@chatroom';
  const rows:any[]=[{seq:2,id:'new',direction:'in',profile:'companion',at:now-1000,payload:{}}];
  const options:CodexRunOptions={cwd:root,mode:'plan',prompt:'@阮阮 test@example.com @_@',
    conversation:{accountId:'a',peerId:'peer',roomId:room,messageIds:['new']},
    roomContext:{roomId:room,focus:{actorId:'alice',participation:'direct'},messages:[]} as any};
  assert.equal(activeConversationDecision(options,rows,now)?.bypassed,true);
  assert.equal(activeConversationDecision({...options,roomContext:{...options.roomContext!,
    focus:{actorId:'bob',actorName:'小乙',participation:'direct'}}},rows,now)?.bypassed,true);
  for(const focus of [{actorId:'alice',participation:'ambient'},{actorId:'',participation:'direct'}])
    assert.equal(activeConversationDecision({...options,roomContext:{...options.roomContext!,focus} as any},rows,now),undefined);
  assert.equal(activeConversationDecision({...options,conversation:{...options.conversation!,roomId:'another@chatroom'}},rows,now),undefined);
  assert.equal(activeConversationDecision({...options,conversation:{...options.conversation!,person:{actorId:'bob'} as any}},rows,now),undefined);
});

test('private first contact skips M0 but still runs generation and a normal fact review',async()=>{
  const accountId='live-follow-up',journal=createConversationStore(accountId,'alice'),now=Date.now();
  const current=journal.record('in',{message_id:'new',item_list:[{type:1,text_item:{text:'吃面吧'}}]},now-1000,undefined,'companion');
  const options:CodexRunOptions={cwd:root,mode:'plan',profile:'companion',prompt:'吃面吧',
    personaContext:{version:'ruanruan-core-v6',fingerprint:'offline',files:[],bytes:0},
    developerInstructions:'自然聊天。',model:'gpt-6-sol',reasoningEffort:'low',serviceTier:'default',
    reviewTarget:{model:'gpt-6-sol',reasoningEffort:'medium',serviceTier:'default'},
    replyDecisionTarget:{provider:'openai',model:'gpt-5.6-luna',reasoningEffort:'none',serviceTier:'default'},
    conversation:{accountId,peerId:'alice',messageIds:[current]}};
  const order:string[]=[];
  const result=await runConversationTurn(options,{workingDirectory:root,state:'idle',memoryVersion:1,companionVersion:6},createMemoryStore(accountId),()=>{},async call=>{
    order.push(call.profile!);
    assert.equal(call.model,'gpt-6-sol');
    return call.profile==='companion'?{...response('那就吃面。'),threadId:'offline-thread'}:response('{"verdict":"pass","issues":[]}');
  },async()=>{throw Error('a delivered follow-up must not call M0');});
  assert.deepEqual(order,['companion','consolidation']);assert.equal(result.replyDecision?.bypassed,true);
  assert.ok(hasCharacterApproval(result));assert.equal(result.replyText,'那就吃面。');
});

test('first-contact greeting needs only M1 while keeping delivery approval',async()=>{
  const accountId='first-greeting',journal=createConversationStore(accountId,'alice');
  const current=journal.record('in',{message_id:'hello',item_list:[{type:1,text_item:{text:'早呀'}}]},Date.now(),undefined,'companion');
  const options:CodexRunOptions={cwd:root,mode:'plan',profile:'companion',prompt:'早呀',
    personaContext:{version:'ruanruan-core-v6',fingerprint:'offline',files:[],bytes:0},
    conversation:{accountId,peerId:'alice',messageIds:[current]},
    replyDecisionTarget:{provider:'openai',model:'gpt-5.6-luna',reasoningEffort:'none',serviceTier:'default'}};
  let calls=0;
  const result=await runConversationTurn(options,{workingDirectory:root,state:'idle',memoryVersion:1,companionVersion:6},
    createMemoryStore(accountId),()=>{},async call=>{
      calls++;assert.equal(call.profile,'companion');
      return {...response('早呀\n<<<RUANRUAN_STATE>>>{}'),toolCalls:0,threadId:'offline-greeting'};
    },async()=>{throw Error('must not call M0');});
  assert.equal(calls,1);assert.equal(result.replyDecision?.bypassed,true);
  assert.equal(result.characterReview?.model,'local-simple-reply');assert.ok(hasCharacterApproval(result));
});

test('compact review drops duplicate background and unrelated life state, retaining cited memories',()=>{
  const source:any={characterFacts:'固定背景'.repeat(1000),user:'还记得香菜吗',
    facts:{now:'2026-11-16 14:00',timezone:'Asia/Shanghai',notes:[{id:'n',text:'我不吃香菜'}],
      facts:[{id:'f',text:'香菜过敏'}],recent:[{id:'r',text:'今天别放香菜'}],
      state:{life:{recent:Array.from({length:100},()=>({text:'无关生活记录'.repeat(40)}))},interaction:{relationship:{large:'关系数值'.repeat(500)}}}},
    recalledMemory:[{scope:'private',messages:[{id:'old',text:'上次也没放香菜'}]}]};
  const before=JSON.stringify(source),compact=compactReviewContext(source,'我记着，别放香菜。');
  assert.equal(compact.characterFacts,undefined);assert.equal(compact.facts.state.life,undefined);
  assert.deepEqual(compact.facts.facts,source.facts.facts);assert.deepEqual(compact.facts.recent,source.facts.recent);
  assert.deepEqual(compact.recalledMemory,source.recalledMemory);assert.equal(JSON.stringify(source),before);
  assert.ok(JSON.stringify(compact).length<before.length*.2);
});

test('money, work schedules, weather and numeric energy use the exact source snapshot',()=>{
  const life={metrics:{finance:{balance:500,simulated:true},energy:43},weekPlan:{monday:'晚班'},weather:{city:'苏州',temperature:12}};
  const finance=reviewLifeEvidence(life,'余额只有100元。');assert.deepEqual(finance.finance,life.metrics.finance);
  const decision=factualDecision({verdict:'revise' as const,issues:['余额'],conflicts:[{quote:'100元',source:'/life/finance/balance',fact:'500'}]},'余额只有100元。',{life:finance});
  assert.equal(decision.verdict,'revise');
  assert.deepEqual(reviewLifeEvidence(life,'星期一上晚班。').weekPlan,life.weekPlan);
  assert.deepEqual(reviewLifeEvidence(life,'苏州天气12度。').weather,life.weather);
  assert.equal(reviewLifeEvidence(life,'体力43。').energy,43);
  assert.equal(reviewLifeEvidence(life,'好呀。').finance,undefined);
});
