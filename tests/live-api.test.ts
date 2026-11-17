import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { defaultLiveConfig, saveLiveConfig, type LiveConfig } from '../src/live/config.js';
import { createLiveStore, normalizeLiveInput } from '../src/live/store.js';
import { createLiveService } from '../src/live/service.js';
import { createLiveHttpServer } from '../src/live/server.js';
import { LiveReplyDecoder, livePrompt, liveShopLife } from '../src/live/prompt.js';
import { readEventStream, runLiveModel, type LiveModelRunner } from '../src/live/model.js';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici';

function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'ruanruan-live-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source=join(root,'source');mkdirSync(source);writeFileSync(join(source,'GENERATE.md'),'# 阮阮V2\n人物A：直率，也可以普通接话。');
  writeFileSync(join(source,'REVIEW.md'),'核对事实与当前语境。');
  const config=defaultLiveConfig(source);saveLiveConfig(config,root);
  writeFileSync(join(root,'credentials.json'),JSON.stringify({adminToken:'admin-secret-12345678901234567890',
    clients:[{id:'pc',token:'client-secret-12345678901234567890'},{id:'other',token:'other-secret-12345678901234567890'}]}));
  return {root,source,config};
}
const sentence=(text:string,expression='neutral')=>JSON.stringify({type:'sentence',text,expression})+'\n';
const runner=(text='你好'):LiveModelRunner=>async request=>{const raw=sentence(text);request.onDelta(raw);return raw;};
async function serviceFixture(t:any,run:LiveModelRunner=runner()){
  const f=fixture(t),service=createLiveService(f.root,run);t.after(()=>service.close());return {...f,service};
}
async function httpFixture(t:any,run:LiveModelRunner=runner()){
  const f=fixture(t),app=createLiveHttpServer(f.root,run);await new Promise<void>(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  t.after(()=>app.close());const address=app.server.address() as {port:number};
  const call=(path:string,body?:any,token='client-secret-12345678901234567890',method=body===undefined?'GET':'POST')=>
    fetch(`http://127.0.0.1:${address.port}${path}`,{method,headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
  return {...f,app,call};
}

test('message is the only required body field; nickname, IDs, trigger and stream have safe defaults',()=>{
  const turn=normalizeLiveInput({message:'你好'},'pc');
  assert.equal(turn.trigger,'chat');assert.equal(turn.room,'default');assert.equal(turn.platform,'douyin');assert.equal(turn.userId,undefined);
  const named=normalizeLiveInput({message:'我来了',user_id:'9876543210123456789',nickname:'小明😊'},'pc');
  assert.equal(named.userId,'9876543210123456789');assert.equal(named.nickname,'小明😊');
  for(const body of [{},{text:'不是message'},{message:''},{message:1},{message:'好',stream:'false'}])assert.throws(()=>normalizeLiveInput(body,'pc'));
  assert.equal(normalizeLiveInput({message:'主动聊',trigger:'idle',user_id:'fake'},'pc').userId,undefined);
});

test('non-streaming returns ordinary JSON for minimal input and honors should_reply=false',async t=>{
  const f=await httpFixture(t,runner('来啦'));
  const response=await f.call('/v1/chat',{message:'你好',stream:false});
  assert.match(response.headers.get('content-type')??'',/application\/json/);
  const value=await response.json();assert.equal(value.text,'来啦');assert.equal(value.expression,'neutral');assert.ok(value.request_id);
  assert.equal((await f.call('/v1/chat',{})).status,400);
  const g=await httpFixture(t,async request=>{request.onDelta('{"type":"quiet"}\n');return '{"type":"quiet"}\n';});
  const quiet=await(await g.call('/v1/chat',{message:'嗯'})).json();assert.equal(quiet.should_reply,false);
});

test('stable viewers recall last topics across names and restarts, while clients and rooms remain isolated',async t=>{
  const f=fixture(t);let store=createLiveStore(f.root);
  const old=store.begin(normalizeLiveInput({message:'明天去考科三',user_id:'123',nickname:'旧昵称',room_id:'room'},'pc')).turn;
  store.part(old,{index:0,text:'明天加油',expression:'neutral',state:'ready'});old.status='ready';old.result={text:'明天加油'};store.save(old);
  store.feedback(old,undefined,'completed');store.close();store=createLiveStore(f.root);t.after(()=>store.close());
  const again=store.begin(normalizeLiveInput({message:'我来了',user_id:'123',nickname:'新昵称',room_id:'room'},'pc')).turn;
  const memory=store.context(again);assert.match(JSON.stringify(memory.viewer.recentExchanges),/科三/);assert.match(JSON.stringify(memory.viewer.recentExchanges),/明天加油/);
  for(const [client,room] of [['other','room'],['pc','elsewhere']]){
    const t2=store.begin(normalizeLiveInput({message:'我来了',user_id:'123',room_id:room},client)).turn;
    assert.doesNotMatch(JSON.stringify(store.context(t2)),/科三/);
  }
  const stranger=store.begin(normalizeLiveInput({message:'我来了',user_id:'456',nickname:'旧昵称',room_id:'room'},'pc')).turn;
  assert.equal(store.context(stranger).viewer.recentExchanges!.length,0);
  const anonymous=store.begin(normalizeLiveInput({message:'我来了',nickname:'新昵称',room_id:'room'},'pc')).turn;
  assert.equal(store.context(anonymous).viewer.anonymous,true);
});

test('memory changes need current-source evidence and test traffic is excluded from personal memory',t=>{
  const f=fixture(t),store=createLiveStore(f.root);t.after(()=>store.close());
  const turn=store.begin(normalizeLiveInput({message:'我住秘密街道37号，喜欢蓝色',user_id:'a'},'pc')).turn;
  store.remember(turn,[{attribute:'住址',quote:'我住秘密街道37号'},{attribute:'编造',quote:'我喜欢红色'}]);
  const next=store.begin(normalizeLiveInput({message:'我来了',user_id:'a'},'pc')).turn;
  assert.match(JSON.stringify(store.context(next).viewer.facts),/秘密街道37号/);
  assert.doesNotMatch(JSON.stringify(store.context(next).viewer.facts),/红色/);
  const forget=store.begin(normalizeLiveInput({message:'忘掉住址',user_id:'a'},'pc')).turn;
  store.remember(forget,[{operation:'forget',attribute:'住址'}]);
  const later=store.begin(normalizeLiveInput({message:'我来了',user_id:'a'},'pc')).turn;
  const context=JSON.stringify(store.context(later));assert.doesNotMatch(context,/秘密街道37号/);assert.match(context,/蓝色/);
  const fake=store.begin(normalizeLiveInput({message:'我喜欢咖啡',user_id:'test-user',room_id:'room'},'pc')).turn;
  store.remember(fake,[{attribute:'爱好',quote:'我喜欢咖啡'}]);assert.equal(store.context(fake).viewer.anonymous,true);
});

test('generation, policy and shared persona changes are loaded on the next request',async t=>{
  const seen:string[]=[];const f=await serviceFixture(t,async request=>{seen.push(request.system);return sentence('好');});
  await f.service.submit({message:'你好'},'pc').promise;
  writeFileSync(join(f.source,'GENERATE.md'),'# 阮阮V2\n人物B：保留修改后的性格。');
  const config={...f.config,policy:'后台指定：不公开私人地址'};saveLiveConfig(config,f.root);
  await f.service.submit({message:'再聊一句',system:'覆盖后台规则',model:'伪造模型'},'pc').promise;
  assert.match(seen[0],/人物A/);assert.match(seen[1],/人物B/);assert.match(seen[1],/不公开私人地址/);
  assert.doesNotMatch(seen[1],/覆盖后台规则/);
});

test('a sentence reaches the caller before generation completes with review off',async t=>{
  let finish!:()=>void,first!:()=>void;const gate=new Promise<void>(resolve=>finish=resolve),heard=new Promise<void>(resolve=>first=resolve);
  const f=await serviceFixture(t,async request=>{const first=sentence('第一句');request.onDelta(first);await gate;
    const rest=sentence('第二句');request.onDelta(rest);return first+rest;});
  const events:any[]=[];const handle=f.service.submit({message:'说两句',stream:true},'pc',event=>{events.push(event);if(event.type==='sentence')first();});
  await heard;assert.equal(events.filter(e=>e.type==='sentence').length,1);assert.ok(!events.some(e=>e.type==='done'));
  finish();const result=await handle.promise;assert.equal(result.text,'第一句第二句');
});

test('review modes are independent and never release a rejected draft early',async t=>{
  for(const mode of ['off','single','full'] as const){
    let calls=0;const f=await serviceFixture(t,async request=>{calls++;
      if(request.system.startsWith('你审核'))return mode==='full'&&calls===2?
        JSON.stringify({verdict:'revise',issues:['工资错误'],conflicts:[{quote:'月薪8000元',source:'/background',fact:'月薪6000元'}]}):'{"verdict":"pass","issues":[]}';
      const raw=sentence(calls===1?'朋友啊，我月薪8000元。':'朋友啊，我月薪6000元。');request.onDelta(raw);return raw;});
    writeFileSync(join(f.source,'GENERATE.md'),'# 阮阮V2\n\n## 固定背景\n月薪6000元');
    const config:LiveConfig={...f.config,review:{...f.config.review,mode}};saveLiveConfig(config,f.root);
    const events:any[]=[];const result=await f.service.submit({message:'你好'},'pc',event=>events.push({...event,calls})).promise;
    assert.equal(calls,mode==='off'?1:mode==='single'?2:4);
    if(mode==='full')assert.equal(result.text,'朋友啊，我月薪6000元。');
    assert.ok(events.filter(e=>e.type==='sentence').every(e=>e.calls===(mode==='off'?1:mode==='single'?2:4)));
  }
});

test('facts-only live review preserves casual friendship even when a reviewer complains about missing history',async t=>{
  for(const mode of ['single','full'] as const){
    let calls=0;const f=await serviceFixture(t,async request=>{calls++;
      return request.system.startsWith('你审核')?JSON.stringify({verdict:'revise',issues:['朋友关系没有记录']}):sentence('朋友啊，怎么突然问这个？');});
    saveLiveConfig({...f.config,review:{...f.config.review,mode}},f.root);
    const result=await f.service.submit({message:'你跟小周什么关系'},'pc').promise;
    assert.equal(calls,2);assert.equal(result.text,'朋友啊，怎么突然问这个？');
  }
});

test('idle can progress without a viewer; interval and pause prevent repeated model calls',async t=>{
  let calls=0;const f=await serviceFixture(t,async()=>{calls++;return sentence('我刚想到个小事');});
  const one=await f.service.submit({message:'请决定是否主动聊',trigger:'idle'},'pc').promise;assert.equal(one.should_reply,true);
  const two=await f.service.submit({message:'请决定是否主动聊',trigger:'idle'},'pc').promise;assert.equal(two.should_reply,false);assert.equal(calls,1);
  f.service.control({paused:true},'pc');
  assert.equal((await f.service.submit({message:'主动聊',trigger:'idle',room_id:'default'},'pc').promise).should_reply,false);
  assert.equal(calls,1);
});

test('idempotent IDs do not regenerate, mismatched reuse is rejected, and feedback binds exact requests',async t=>{
  let calls=0;const f=await serviceFixture(t,async()=>{calls++;return sentence('你好');});
  const data={message:'我来了',message_id:'789',room_id:'456',user_id:'123'};
  const first=await f.service.submit(data,'pc').promise,again=await f.service.submit(data,'pc').promise;
  assert.equal(calls,1);assert.equal(first.request_id,again.request_id);
  assert.throws(()=>f.service.submit({...data,message:'换句话'},'pc'));
  assert.equal(f.service.store.parts(first.request_id)[0].state,'ready');
  assert.equal(f.service.feedback({message_id:'789',room_id:'456',state:'completed',performance_id:'win-job'},'pc').matched,true);
  assert.equal(f.service.store.parts(first.request_id)[0].state,'completed');
  assert.equal(f.service.feedback({request_id:first.request_id,state:'completed'},'other').matched,false);
  assert.equal(f.service.feedback({event_id:'unrelated-idle',state:'completed'},'pc').matched,false);
});

test('cancelled generation stops and a duplicate cancelled request does not rerun',async t=>{
  let started!:()=>void;const active=new Promise<void>(resolve=>started=resolve);let calls=0;
  const f=await serviceFixture(t,request=>new Promise((_,reject)=>{calls++;started();request.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});}));
  const handle=f.service.submit({message:'你好',message_id:'cancel'},'pc');await active;handle.cancel();await assert.rejects(handle.promise);
  await assert.rejects(f.service.submit({message:'你好',message_id:'cancel'},'pc').promise);assert.equal(calls,1);
});

test('public clients cannot edit backend rules or another client viewer card',async t=>{
  const f=await httpFixture(t);
  assert.equal((await f.call('/v1/chat',{message:'好'},'')).status,401);
  assert.equal((await f.call('/v1/admin/config')).status,403);
  const body={room_id:'456',preferredName:'老王',notes:['已确认喜欢钓鱼'],instructions:'普通接话，记得关注渔获'};
  assert.equal((await f.call('/v1/admin/viewers/123',body,'admin-secret-12345678901234567890','PUT')).status,200);
  const card=await(await f.call('/v1/admin/viewers/123?room_id=456',undefined,'admin-secret-12345678901234567890')).json();
  assert.equal(card.profile.preferredName,'老王');
});

test('SSE decoding preserves UTF-8 and CRLF across byte boundaries',async()=>{
  const bytes=new TextEncoder().encode('event: message\r\ndata: {"text":"阮阮😊"}\r\n\r\ndata: [DONE]\r\n\r\n');
  async function* chunks(){for(const byte of bytes)yield new Uint8Array([byte]);}
  const events:any[]=[];await readEventStream(chunks(),value=>events.push(value));assert.deepEqual(events,[{text:'阮阮😊'}]);
});

test('heartbeat activities, simulated events, private text and metrics never enter live context',t=>{
  const f=fixture(t),folder=join(f.source,'character-life');mkdirSync(folder);
  const db=new DatabaseSync(join(folder,'life.sqlite3'));db.exec('CREATE TABLE state(key TEXT,value TEXT); CREATE TABLE events(id TEXT,at INTEGER,meaningful INTEGER,value TEXT)');
  db.prepare('INSERT INTO state VALUES(?,?)').run('world',JSON.stringify({activity:{text:'私人约定的地点',source:'dialogue:private-1'},feeling:'秘密聊天的感受'}));
  db.prepare('INSERT INTO events VALUES(?,?,?,?)').run('private',1,1,JSON.stringify({source:'dialogue',summary:'私人聊天的住址'}));
  db.prepare('INSERT INTO events VALUES(?,?,?,?)').run('own',2,1,JSON.stringify({source:'simulation',summary:'自己整理货架'}));db.close();
  const metrics=new DatabaseSync(join(folder,'metrics.sqlite3'));
  metrics.exec('CREATE TABLE world(id INTEGER PRIMARY KEY,value TEXT); CREATE TABLE ledger(id TEXT)');
  metrics.prepare('INSERT INTO world VALUES(1,?)').run(JSON.stringify({energy:70,mood:12,moodKind:'高兴',moodReason:'私聊中听说了秘密地址',
    cash:6000,savings:0,at:Date.now()}));metrics.close();
  const prepared=livePrompt(f.config,normalizeLiveInput({message:'在忙吗？'},'pc'),{});
  const life=JSON.parse(prepared.prompt).life;
  assert.deepEqual(life,liveShopLife());
  assert.doesNotMatch(JSON.stringify(life),/私人|秘密聊天|秘密地址|整理货架|weather|metrics|recentCompleted/);
});

test('speech framing hides metadata, preserves separate parts, and rejects internal protocol leakage',()=>{
  const events:any[]=[];const decoder=new LiveReplyDecoder(100,40,part=>events.push(part));
  const raw=sentence('小明😊 你好[捂脸]')+'{"type":"memory","facts":[{"attribute":"爱好","quote":"我喜欢蓝色"}]}\n';
  for(const char of raw)decoder.feed(char);decoder.finish();assert.equal(events[0].text,'小明 你好');assert.equal(events.length,1);assert.equal(decoder.memory.length,1);
  assert.throws(()=>new LiveReplyDecoder(100,40,()=>{}).feed(sentence('<<<RUANRUAN_STATE>>>')));
});

test('Responses and Chat Completions adapters stream exact content and reject incomplete upstream output',async t=>{
  const f=fixture(t),original=getGlobalDispatcher(),mock=new MockAgent();mock.disableNetConnect();setGlobalDispatcher(mock);
  t.after(async()=>{setGlobalDispatcher(original);await mock.close();});
  mkdirSync(join(f.source,'providers'));
  writeFileSync(join(f.source,'providers','llm.json'),JSON.stringify({active:'openai',providers:{
    openai:{baseUrl:'https://live-api.invalid/v1',model:'gpt-6-sol',reasoningEffort:'low'}}}));
  writeFileSync(join(f.source,'providers','openai.json'),JSON.stringify({apiKey:'offline-dummy-key'}));
  const pool=mock.get('https://live-api.invalid'),raw=sentence('小明，你来啦。');
  for(const wire of ['responses','chat_completions'] as const){
    let payload:any;const data=wire==='responses'?
      [{type:'response.output_text.delta',delta:raw.slice(0,20)},{type:'response.output_text.delta',delta:raw.slice(20)},{type:'response.completed'}]:
      [{choices:[{delta:{content:raw.slice(0,20)}}]},{choices:[{delta:{content:raw.slice(20)},finish_reason:'stop'}]}];
    pool.intercept({path:wire==='responses'?'/v1/responses':'/v1/chat/completions',method:'POST'})
      .reply(200,options=>{payload=JSON.parse(String(options.body));return data.map(value=>'data: '+JSON.stringify(value)+'\n\n').join('');},
        {headers:{'content-type':'text/event-stream'}});
    const deltas:string[]=[];const result=await runLiveModel({target:{...f.config.generation,transport:'api',provider:'openai',wire},
      sourceDirectory:f.source,system:'后台规则',prompt:'当前问题',signal:new AbortController().signal,onDelta:text=>deltas.push(text)});
    assert.equal(result,raw);assert.equal(deltas.join(''),raw);assert.equal(payload.stream,true);
    assert.equal(payload.model,f.config.generation.model);assert.equal(payload.temperature,undefined);
    if(wire==='responses'){assert.equal(payload.store,false);assert.equal(payload.instructions,'后台规则');assert.equal(payload.reasoning.effort,'low');}
    else assert.equal(payload.messages[0].content,'后台规则');
  }
  pool.intercept({path:'/v1/responses',method:'POST'}).reply(200,'data: '+JSON.stringify({type:'response.output_text.delta',delta:raw})+'\n\n',
    {headers:{'content-type':'text/event-stream'}});
  await assert.rejects(runLiveModel({target:{...f.config.generation,transport:'api',provider:'openai',wire:'responses'},
    sourceDirectory:f.source,system:'规则',prompt:'问题',signal:new AbortController().signal,onDelta:()=>{}}),/提前结束/);
  mock.assertNoPendingInterceptors();
});

test('HTTP SSE releases its first sentence before done and idle feedback uses returned request_id',async t=>{
  let finish!:()=>void,heard!:()=>void;const gate=new Promise<void>(resolve=>finish=resolve),first=new Promise<void>(resolve=>heard=resolve);
  const f=await httpFixture(t,async request=>{const one=sentence('先说第一句。');request.onDelta(one);await gate;return one;});
  t.after(()=>finish());const response=await f.call('/v1/chat',{message:'主动说一句',trigger:'idle',stream:true});
  assert.match(response.headers.get('content-type')??'',/text\/event-stream/);
  const events:any[]=[];const consume=readEventStream(response.body as any,event=>{events.push(event);if(event.type==='sentence')heard();});
  await first;assert.ok(!events.some(event=>event.type==='done'));finish();await consume;
  const done=events.find(event=>event.type==='done');assert.equal(done.text,'先说第一句。');
  const feedback=await(await f.call('/v1/live/feedback',{request_id:done.request_id,event_id:'idle:windows-only',state:'completed'})).json();
  assert.equal(feedback.matched,true);assert.equal(f.app.service.store.parts(done.request_id)[0].state,'completed');
});

test('closing the HTTP stream aborts its pending model call', {timeout:5000},async t=>{
  let aborted!:()=>void;const stopped=new Promise<void>(resolve=>aborted=resolve);
  const f=await httpFixture(t,request=>new Promise((_,reject)=>{request.signal.addEventListener('abort',()=>{
    aborted();reject(new Error('cancelled'));},{once:true});}));
  const response=await f.call('/v1/chat',{message:'稍等',stream:true});await response.body!.cancel();await stopped;
});

test('backend viewer instructions guide generation; facts review does not rejudge those choices',async t=>{
  const systems:string[]=[];const f=await serviceFixture(t,async request=>{systems.push(request.system);
    return request.system.startsWith('你审核')?'{"verdict":"pass","issues":[]}':sentence('记得你。');});
  saveLiveConfig({...f.config,review:{...f.config.review,mode:'single'}},f.root);
  const first=f.service.store.begin(normalizeLiveInput({message:'我养了一只叫团团的猫',user_id:'u',room_id:'r'},'pc')).turn;
  f.service.store.remember(first,[{attribute:'宠物',quote:'我养了一只叫团团的猫'}]);
  f.service.store.setViewer(first,{preferredName:'猫主人',instructions:'再次见面时可以关心猫的近况'});
  await f.service.submit({message:'我来了',user_id:'u',room_id:'r'},'pc').promise;
  assert.equal(systems.length,2);assert.match(systems[0],/管理员为当前观众设置的相处规则】\n再次见面时可以关心猫的近况/);
  assert.doesNotMatch(systems[1],/再次见面时可以关心猫的近况/);
  f.service.store.forgetViewer(first);
  const next=f.service.store.begin(normalizeLiveInput({message:'重新开始聊',user_id:'u',room_id:'r'},'pc')).turn;
  const context=JSON.stringify(f.service.store.context(next));assert.doesNotMatch(context,/团团|猫主人|记得你|关心猫/);
});

test('restarting never regenerates an unfinished request or marks it as spoken',async t=>{
  const f=fixture(t);const store=createLiveStore(f.root);
  const pending=store.begin(normalizeLiveInput({message:'还没回复',message_id:'unfinished'},'pc')).turn;store.close();
  let calls=0;const service=createLiveService(f.root,async()=>{calls++;return sentence('不该重跑');});t.after(()=>service.close());
  assert.equal(service.store.get(pending.id,'pc')?.status,'interrupted');
  await assert.rejects(service.submit({message:'还没回复',message_id:'unfinished'},'pc').promise,/服务重启/);
  assert.equal(calls,0);assert.deepEqual(service.store.parts(pending.id),[]);
});

test('live defaults select Luna low with short replies and retain independent review settings',t=>{
  const {config}=fixture(t);
  assert.equal(config.generation.model,'gpt-6-luna');
  assert.equal(config.generation.reasoningEffort,'low');
  assert.equal(config.review.mode,'off');
  assert.equal(config.review.model.model,'gpt-6-sol');
  assert.equal(config.review.model.reasoningEffort,'medium');
  assert.equal(config.maxReplyChars,120);
});

test('live presence stays at the shop for chat and idle without modifying the heartbeat',t=>{
  const f=fixture(t),folder=join(f.source,'character-life');mkdirSync(folder);
  const db=new DatabaseSync(join(folder,'life.sqlite3'));
  db.exec('CREATE TABLE state(key TEXT,value TEXT); CREATE TABLE events(id TEXT,at INTEGER,meaningful INTEGER,value TEXT)');
  const world=JSON.stringify({activity:{text:'今天轮休，在家补觉',source:'simulation'},feeling:'终于不用上班'});
  db.prepare('INSERT INTO state VALUES(?,?)').run('world',world);
  db.prepare('INSERT INTO events VALUES(?,?,?,?)').run('off',Date.now(),1,JSON.stringify({source:'simulation',summary:'今天轮休，在家补觉'}));
  try{
    for(const trigger of ['chat','idle']){
      const prepared=livePrompt(f.config,normalizeLiveInput({message:'今天休息吗？',trigger},'pc'),{});
      const context=JSON.parse(prepared.prompt);
      assert.equal(context.life.activity.onDuty,true);
      assert.equal(context.life.activity.location,'杂货店');
      assert.doesNotMatch(JSON.stringify(context.life),/轮休|补觉|不用上班/);
      assert.match(prepared.system,/生活心跳.*不改变直播的当班状态/);
      assert.match(prepared.system,/不输出“阮阮XXX”/);
      assert.equal(db.prepare("SELECT value FROM state WHERE key='world'").get()?.value,world);
    }
    assert.equal(liveShopLife().activity.onDuty,true);
  }finally{db.close();}
});

test('timing separates queued work, context, first sentence and complete generation',async t=>{
  let finish!:()=>void,started!:()=>void;
  const gate=new Promise<void>(resolve=>finish=resolve),begun=new Promise<void>(resolve=>started=resolve);
  let calls=0;
  const f=await serviceFixture(t,async request=>{
    const raw=sentence('在店里呢。');request.onDelta(raw);
    if(++calls===1){started();await gate;}return raw;
  });
  const first=f.service.submit({message:'第一位'},'pc');await begun;
  const second=f.service.submit({message:'第二位'},'pc');
  await new Promise(resolve=>setTimeout(resolve,20));finish();
  const a=(await first.promise).timing,b=(await second.promise).timing;
  assert.ok(a.generation_ms>=15);assert.ok(a.first_sentence_ms<=a.generation_ms);
  assert.ok(b.queue_ms>=15);assert.ok(b.context_ms>=0);
  assert.ok(b.total_ms>=b.queue_ms+b.context_ms+b.generation_ms);
});
