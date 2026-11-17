import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root=mkdtempSync(join(tmpdir(),'chat-retry-suite-'));
process.env.WCB_DATA_DIR=root;
const { createMemoryStore } = await import('../src/memory.js');
const { createConversationStore } = await import('../src/conversation.js');
const { runConversationTurn } = await import('../src/chat-retry.js');
const { hasCharacterApproval } = await import('../src/character-review.js');
const { hasUnconsumedChatInput } = await import('../src/jobs.js');
const { CHARACTER_TURN_TIMEOUT_MS } = await import('../src/constants.js');
test.after(()=>rmSync(root,{recursive:true,force:true}));
import type { CodexRunOptions, CodexRunResult } from '../src/codex/bridge.js';
import type { Session } from '../src/session.js';

const capacity = 'Selected model is at capacity. Please try a different model.';
const result = (error?: string): CodexRunResult => ({ error, replyText: '', commands: [], fileChanges: [] });
function fixture(t: any) {
  const accountId = `chat-retry-${randomUUID()}`, peerId = 'owner';
  const memory = createMemoryStore(accountId), journal = createConversationStore(accountId, peerId);
  t.after(() => { rmSync(memory.dir, { recursive: true, force: true }); rmSync(journal.path, { force: true }); });
  const session: Session = { workingDirectory: '/tmp', state: 'idle', threadId: 'old-thread', memoryVersion: 1, companionVersion: 5 };
  const options: CodexRunOptions = { prompt: '周六钓什么鱼', cwd: '/tmp', mode: 'plan', model: 'gpt-6.1-terra',
    reasoningEffort: 'low', serviceTier: 'fast', profile: 'companion', conversation: { accountId, peerId } };
  return { memory, journal, session, options };
}

test('capacity recovery starts one fresh Terra thread with actual history, relevant memory and accepted followups', async t => {
  const { memory, journal, session, options } = fixture(t);
  memory.remember('fish', '周六钓鲫鱼，用玉米', 'in:remember', Date.now());
  const news = journal.record('out', { client_id: 'news', item_list: [{ type: 1, text_item: { text: '今天整理的新闻里提到了城市数字化' } }] }, Date.now(), undefined, 'companion');
  const input = journal.record('in', { message_id: 'question', item_list: [{ type: 1, text_item: { text: options.prompt } }] }, Date.now(), undefined, 'companion');
  const followup = journal.record('in', { message_id: 'followup', item_list: [{ type: 1, text_item: { text: '用什么鱼饵呢' } }] }, Date.now(), undefined, 'companion');
  journal.markSeen('old-thread', [news, followup]);
  options.conversation!.messageIds = [input];
  const calls: CodexRunOptions[] = [];
  const events: any[] = []; options.onEvent = event => events.push(event);
  const answer = await runConversationTurn(options, session, memory, () => {}, async call => {
    calls.push(call);
    return calls.length === 1
      ? { ...result(capacity), threadId: 'old-thread', acceptedInputIds: [followup], timing: { elapsedMs: 20 } }
      : { ...result(), threadId: 'new-thread', replyText: '鲫鱼，用玉米呀', timing: { elapsedMs: 30, firstTokenMs: 10 } };
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].threadId, 'old-thread'); assert.equal(calls[1].threadId, undefined);
  for (const call of calls) { assert.equal(call.model, 'gpt-6.1-terra'); assert.equal(call.serviceTier, 'fast'); }
  assert.match(calls[1].prompt, /周六钓鲫鱼[，,]用玉米/);
  assert.match(calls[1].prompt, /今天整理的新闻里提到了城市数字化/);
  assert.match(calls[1].currentUser!, /周六钓什么鱼[\s\S]*用什么鱼饵呢/);
  assert.deepEqual(calls[1].conversation?.messageIds, [input, followup]);
  assert.equal(answer.capacityRetries, 1); assert.deepEqual(answer.acceptedInputIds, [followup]);
  assert.equal(answer.timing?.elapsedMs, 50); assert.equal(answer.timing?.firstTokenMs, 30);
  assert.equal(session.threadId, 'new-thread'); assert.equal(session.rotateBeforeNext, false);
  assert.equal(journal.prepare('new-thread', []).text, '');
  assert.ok(events.some(event=>event.type==='chat.capacity_retry'));
});

test('continued capacity failures stop after one retry and keep the next message recoverable', async t => {
  const { memory, session, options } = fixture(t);
  let calls = 0;
  const answer = await runConversationTurn(options, session, memory, () => {}, async () => {
    calls++; return { ...result(capacity), threadId: `thread-${calls}` };
  });
  assert.equal(calls, 2); assert.equal(answer.error, capacity); assert.equal(answer.capacityRetries, 1);
  assert.equal(session.rotateBeforeNext, true);
});

test('work, quota failures and user cancellation never trigger automatic replay', async t => {
  for (const scenario of ['work', 'quota', 'cancel', 'normal'] as const) {
    const { memory, session, options } = fixture(t);
    const controller = new AbortController(); options.signal = controller.signal;
    if (scenario === 'work') options.profile = 'work';
    let calls = 0;
    const answer = await runConversationTurn(options, session, memory, () => {}, async () => {
      calls++; if (scenario === 'cancel') controller.abort();
      return result(scenario === 'quota' ? 'Usage limit reached' : scenario === 'normal' ? undefined : capacity);
    });
    assert.equal(calls, 1, scenario); assert.equal(answer.capacityRetries, undefined);
  }
});

test('a turn that has executed a command is never replayed even if capacity is reported', async t => {
  const { memory, session, options } = fixture(t);
  let calls = 0;
  await runConversationTurn(options, session, memory, () => {}, async () => {
    calls++; return { ...result(capacity), commands: [{ command: 'touch /tmp/result', exit_code: 0 } as any] };
  });
  assert.equal(calls, 1);
});

test('a newer unconsumed batch retains the old draft without spending a review call', async t => {
  const { memory, session, options } = fixture(t);
  options.personaContext = {version:'ruanruan-core-v6',fingerprint:'offline',files:[],bytes:0};
  options.isSuperseded = accepted => { assert.deepEqual(accepted,['in:followup']); return true; };
  let calls = 0;
  const answer = await runConversationTurn(options, session, memory, () => {}, async () => {
    calls++; return {...result(),replyText:'没听完就生成的旧稿',acceptedInputIds:['in:followup']};
  });
  assert.equal(calls,1);
  assert.equal(answer.superseded,true);
  assert.equal(answer.replyText,'');
  assert.equal(answer.characterReview,undefined);
  assert.equal(answer.retainedDraft?.replyText,'没听完就生成的旧稿');
  assert.equal(session.rotateBeforeNext,true);
});

test('new messages do not restart or review a valid quiet decision',async t=>{
 const {memory,session,options}=fixture(t);
 options.personaContext={version:'ruanruan-core-v6',fingerprint:'offline',files:[],bytes:0};
 options.isSuperseded=()=>true;let calls=0;
 const answer=await runConversationTurn(options,session,memory,()=>{},async()=>{
  calls++;return {...result(),threadId:'quiet-thread',replyText:'<<<RUANRUAN_STATE>>>\n'+JSON.stringify({social:{intent:'chat',effect:'none',mode:'quiet',userQuote:options.prompt}})};
 });
 assert.equal(calls,1);assert.equal(answer.superseded,undefined);assert.equal(answer.replyDisposition,'no_reply');
 assert.equal(answer.characterReview?.checks,0);assert.equal(session.threadId,'quiet-thread');
 assert.notEqual(session.rotateBeforeNext,true);
});

test('freshness uses actual group members and ignores supplements already accepted by steering', () => {
  const context = {kind:'group',conversationId:'room',actorId:'alice',actorName:'同名',conversationName:'群'};
  const job:any={accountId:'freshness',fromUserId:'room-peer',options:{profile:'companion'},session:{chatContext:context}};
  const write=(rows:unknown[])=>writeFileSync(join(root,'message-queue.json'),JSON.stringify([['freshness',rows]]));
  write([{fromUserId:'room-peer',chatContext:{...context,actorId:'bob'},messageIds:['in:2']}]);
  assert.equal(hasUnconsumedChatInput(job),false);
  write([{fromUserId:'room-peer',chatContext:context,messageIds:['in:3','in:4']}]);
  assert.equal(hasUnconsumedChatInput(job,['in:3']),true);
  assert.equal(hasUnconsumedChatInput(job,['in:3','in:4']),false);
  rmSync(join(root,'message-queue.json'));
});

test('low affinity still reaches generation; an explicit finite pause remains honored',async t=>{
 const {memory,session,options}=fixture(t);
 options.personaContext={version:'ruanruan-core-v6',fingerprint:'offline',files:[],bytes:0};
 let pausedUntil=0,calls=0;
 t.mock.method(memory,'socialSnapshot',()=>({relationship:{affection:-24,reluctant:true,pausedUntil}} as any));
 const runner=async()=>{calls++;return result('offline sentinel: stop before review');};
 await runConversationTurn(options,session,memory,()=>{},runner);
 assert.equal(calls,1);
 pausedUntil=Date.now()+60000;
 const paused=await runConversationTurn(options,session,memory,()=>{},runner);
 assert.equal(calls,1);assert.equal(paused.replyDisposition,'no_reply');
});

const gateTarget = {provider:'openai',model:'gpt-5.6-luna',reasoningEffort:'none' as const,serviceTier:'default' as const};
const gateReport = (shouldReply:boolean) => ({at:Date.now(),elapsedMs:12,provider:'openai',model:'gpt-5.6-luna',
  status:'decided' as const,shouldReply,reason:shouldReply?'follow_up' as const:'side_chat' as const,inputTokens:90,outputTokens:10});
test('Luna quiet skips generation, review and memory retrieval without changing the reply thread',async t=>{
 const {memory,session,options}=fixture(t);
 options.personaContext={version:'ruanruan-core-v6',fingerprint:'offline',files:[],bytes:0};
 options.replyDecisionTarget=gateTarget;
 const events:any[]=[];options.onEvent=event=>events.push(event);
 options.isSuperseded=()=>true;
 options.nextInput=()=>{throw Error('the gate must not consume subsequent queued messages');};
 const before=JSON.stringify(session),state=JSON.stringify(memory.load());
 t.mock.method(memory,'prepareTurn',()=>{throw Error('quiet gate must skip retrieval');});
 let decisions=0;
 const answer=await runConversationTurn(options,session,memory,()=>{throw Error('no thread change');},
  async()=>{throw Error('no generation or review');},async()=>{decisions++;return gateReport(false);});
 assert.equal(decisions,1);assert.equal(answer.replyDisposition,'no_reply');assert.equal(answer.generationSkipped,true);
 assert.equal(answer.characterUpdate,undefined);assert.equal(answer.characterReview?.checks,0);
 assert.equal(answer.replyDecision?.inputTokens,90);assert.equal(answer.inputTokens,undefined);
 assert.ok(hasCharacterApproval(answer));assert.equal(hasCharacterApproval({...answer,replyText:'偷偷回复'}),false);
 assert.equal(hasCharacterApproval({...answer,replyDecision:{...gateReport(true)}}),false);
 assert.equal(JSON.stringify(session),before);assert.equal(JSON.stringify(memory.load()),state);
 assert.equal(events.some(event=>event.type==='chat.generation'),false);
});

test('positive Luna decision precedes unchanged generation and factual review, with separate usage',async t=>{
 const {memory,session,options}=fixture(t);
 options.personaContext={version:'ruanruan-core-v6',fingerprint:'offline',files:[],bytes:0};
 options.replyDecisionTarget=gateTarget;options.model='gpt-6-sol';options.reasoningEffort='low';options.serviceTier='default';
 options.reviewTarget={model:'gpt-6-sol',reasoningEffort:'medium',serviceTier:'default'};
 const order:string[]=[];
 const answer=await runConversationTurn(options,session,memory,()=>{},async call=>{
  assert.equal(call.model,'gpt-6-sol');
  assert.doesNotMatch(call.prompt,/"should_reply"|side_chat/);
  if(call.profile==='companion') {
   order.push('generation');assert.equal(call.reasoningEffort,'low');
   return {...result(),replyText:'吃面呀',threadId:'reply-thread',inputTokens:1000,outputTokens:5,timing:{elapsedMs:20}};
  }
  order.push('review');assert.equal(call.reasoningEffort,'medium');
  return {...result(),replyText:'{"verdict":"pass","issues":[]}',inputTokens:500,outputTokens:10};
 },async()=>{order.push('decision');return gateReport(true);});
 assert.deepEqual(order,['decision','generation','review']);assert.equal(answer.replyText,'吃面呀');
 assert.equal(answer.replyDecision?.inputTokens,90);assert.equal(answer.inputTokens,1000);
 assert.equal(answer.generationSkipped,undefined);assert.ok(hasCharacterApproval(answer));
});

test('failed Luna decision retains the original thread without costly generation fallback',async t=>{
 const {memory,session,options}=fixture(t);
 options.personaContext={version:'ruanruan-core-v6',fingerprint:'offline',files:[],bytes:0};
 options.replyDecisionTarget=gateTarget;const before=JSON.stringify(session);
 const answer=await runConversationTurn(options,session,memory,()=>{},async()=>{throw Error('must not fall back');},
  async()=>({...gateReport(false),status:'failed',shouldReply:undefined,error:'接话判断 API HTTP 429'}));
 assert.equal(answer.error,'接话判断 API HTTP 429');assert.equal(answer.generationSkipped,true);
 assert.equal(answer.replyDisposition,undefined);assert.equal(hasCharacterApproval(answer),false);
 assert.equal(JSON.stringify(session),before);
});

test('gate, generation and review share one deadline; a late approval cannot be sent', async t => {
 const {memory,session,options}=fixture(t);
 options.personaContext={version:'ruanruan-core-v6',fingerprint:'offline',files:[],bytes:0};
 options.replyDecisionTarget=gateTarget;
 t.mock.timers.enable({apis:['setTimeout']});
 let started!:()=>void, reviewSignal:AbortSignal|undefined;
 const reviewing=new Promise<void>(resolve=>{started=resolve;});
 let calls=0;
 const pending=runConversationTurn(options,session,memory,()=>{},async call=>{
  calls++;
  if(call.profile==='companion') {
   t.mock.timers.tick(60000);
   return {...result(),replyText:'吃面呀',threadId:'deadline-thread',inputTokens:100,acceptedInputIds:['followup']};
  }
  reviewSignal=call.signal;started();
  await new Promise<void>(resolve=>call.signal!.addEventListener('abort',()=>resolve(),{once:true}));
  // Simulate a reply arriving at the same time as cancellation.
  return {...result(),replyText:'{"verdict":"pass","issues":[]}'};
 },async()=>{t.mock.timers.tick(10000);return gateReport(true);});
 await reviewing;
 t.mock.timers.tick(CHARACTER_TURN_TIMEOUT_MS-70000-1);
 assert.equal(reviewSignal?.aborted,false);
 t.mock.timers.tick(1);
 const answer=await pending;
 assert.equal(reviewSignal?.aborted,true);assert.equal(calls,2);
 assert.match(answer.error!,/超过 90 秒/);assert.equal(answer.replyText,'');
 assert.equal(answer.replyDisposition,undefined);assert.equal(answer.retainedDraft,undefined);
 assert.equal(hasCharacterApproval(answer),false);assert.deepEqual(answer.crossDeliveries,[]);
 assert.equal(answer.inputTokens,100);assert.deepEqual(answer.acceptedInputIds,['followup']);
 assert.equal(session.rotateBeforeNext,true);
});

test('a generation timeout cannot start a capacity retry and a later turn gets a fresh budget', async t => {
 const {memory,session,options}=fixture(t);
 t.mock.timers.enable({apis:['setTimeout']});
 let started!:()=>void,calls=0;
 const generating=new Promise<void>(resolve=>{started=resolve;});
 const pending=runConversationTurn(options,session,memory,()=>{},async call=>{
  calls++;started();
  await new Promise<void>(resolve=>call.signal!.addEventListener('abort',()=>resolve(),{once:true}));
  return result(capacity);
 });
 await generating;t.mock.timers.tick(CHARACTER_TURN_TIMEOUT_MS);
 const answer=await pending;
 assert.equal(calls,1);assert.equal(answer.capacityRetries,undefined);assert.match(answer.error!,/超过 90 秒/);
 let nextSignal:AbortSignal|undefined;
 const next=await runConversationTurn(options,session,memory,()=>{},async call=>{
  nextSignal=call.signal;assert.equal(call.threadId,undefined);
  return {...result(),replyText:'早呀',threadId:'fresh-thread'};
 });
 assert.equal(next.replyText,'早呀');assert.equal(next.error,undefined);
 t.mock.timers.tick(CHARACTER_TURN_TIMEOUT_MS);
 assert.equal(nextSignal?.aborted,false,'successful turns clear their deadline');
});

test('work profile does not inherit the character deadline', async t => {
 const {memory,session,options}=fixture(t);options.profile='work';
 const controller=new AbortController();options.signal=controller.signal;
 t.mock.timers.enable({apis:['setTimeout']});
 const answer=await runConversationTurn(options,session,memory,()=>{},async call=>{
  t.mock.timers.tick(CHARACTER_TURN_TIMEOUT_MS*2);
  assert.equal(call.signal,controller.signal);assert.equal(call.signal?.aborted,false);
  return result();
 });
 assert.equal(answer.error,undefined);
});
