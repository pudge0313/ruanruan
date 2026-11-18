import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const root=mkdtempSync(join(tmpdir(),'life-sleep-intents-'));process.env.WCB_DATA_DIR=root;
const {createLifeStore,lifeOptions,LIFE_TICK_MS}=await import('../src/character-life.js');
const {dailyLifePlan}=await import('../src/life-day-plan.js');
const {selectedLifeChoice,diverseLifeChoices,selectedLifeExperience,LIFE_THREAD_PAUSE_MS}=await import('../src/life-intentions.js');
const {DatabaseSync}=await import('node:sqlite');
const {readSleepStatus}=await import('../src/sleep-policy.js');
test.after(()=>rmSync(root,{recursive:true,force:true}));
function fixture(t:any) {const path=mkdtempSync(join(root,'world-'));const life=createLifeStore(path);return {path,life};}
const day=Date.parse('2026-11-11T09:00:00+08:00');
const result=(value:unknown)=>({replyText:JSON.stringify(value),commands:[],fileChanges:[]});

test('sleep heartbeat is two hours, wakes on the morning boundary and records dreams separately',t=>{
 const {life,path}=fixture(t),bed=Date.parse('2026-11-10T23:00:00+08:00');
 assert.equal(LIFE_TICK_MS,15*60000);assert.equal(life.claimSleep(bed),undefined);
 assert.equal(life.heartbeatDelay(bed),2*3600000);
 const batch=life.claimSleep(bed+2*3600000)!;assert.ok(batch.sleep);
 assert.equal(life.claimSleep(bed+2*3600000+1000),undefined);
 assert.equal(life.settle(batch,result({dreamed:true,summary:'杯子长出小翅膀飞走了',feeling:'有点想笑'}),true,batch.at+1000),true);
 const world=life.snapshot(batch.at+2000);assert.equal(world.dream?.dreamed,true);
 assert.equal(world.recent.at(-1).source,'dream_simulation');assert.match(world.recent.at(-1).summary,/梦里/);
 assert.equal(life.documents().length,0);assert.match(life.heartbeatContext(batch.at+2000)!.waiting,/每两小时/);
 const late=Date.parse('2026-11-11T07:30:00+08:00');
 assert.ok(life.heartbeatDelay(late)<=30*60000);
 assert.equal(readSleepStatus(path,Date.parse('2026-11-11T08:00:00+08:00')).sleeping,false);
});

test('failed or woken-up sleep attempts cannot fabricate a dream or immediately retry',t=>{
 const {life}=fixture(t),night=Date.parse('2026-11-11T03:00:00+08:00'),batch=life.claimSleep(night)!;
 life.observeDialogue(night+1000,night+1000);
 assert.equal(life.settle(batch,result({dreamed:true,summary:'梦境',feeling:'平静'}),true,night+2000),false);
 assert.equal(life.snapshot(night+2000).dream,undefined);
 assert.equal(life.claimSleep(night+20*60000),undefined);
 const next=life.claimSleep(night+2*3600000)!;assert.ok(next);
 assert.equal(life.settle(next,result({dreamed:false}),true,next.at+1000),true);
 assert.equal(life.snapshot(next.at+2000).dream?.dreamed,false);
});

test('a delivered afternoon intention becomes an eligible weighted choice, never an immediate event',t=>{
 const {life,path}=fixture(t);
 life.saveDayPlan(JSON.stringify(dailyLifePlan(day,undefined,'off')),{},day);
 life.observePlan({text:'下午去西湖散步',evidence:'下午有兴致去西湖转一圈',at:day,until:day+10*3600000,messageId:'out:plan',scope:'private-fixture'},day);
 assert.equal(life.intentions(day).length,1);assert.equal(life.snapshot(day).recent.length,0);
 assert.ok(!life.claim(day,true,true)!.choices!.some(choice=>choice.source==='chat'));
 const afternoon=Date.parse('2026-11-11T13:00:00+08:00'),batch=life.claim(afternoon,true,true)!;
 assert.ok(batch);const candidate=batch.choices!.find(choice=>choice.source==='chat')!;assert.ok(candidate);
 const preferences=batch.choices!.map(choice=>({id:choice.id,score:choice.id===candidate.id?100:0}));
 const proposal={action:candidate.action,selectedId:candidate.id,preferences,reason:'下午有精神，也想去湖边走走',detail:{activity:'去西湖边散步，往返计入时间',summary:'沿湖边走了一段后回住处',feeling:'出来走走挺舒服',moodDelta:1,participants:['self']}};
 assert.equal(selectedLifeChoice(JSON.stringify(proposal),batch.choices!).selected.id,candidate.id);
 assert.equal(life.settle(batch,result(proposal),true,afternoon+1000),true);
 assert.equal(life.snapshot(afternoon+2000).recent.length,0);
 assert.equal(life.snapshot(afternoon+91*60000).recent.length,1);
 assert.equal(life.intentions(afternoon+91*60000).length,0);
 assert.throws(()=>selectedLifeChoice(JSON.stringify({...proposal,selectedId:'continue',action:null}),batch.choices!),/highest weighted/);
});

test('cancelled and expired plans do not get executed; dream options have no action tools',t=>{
 const {life,path}=fixture(t);
 life.observePlan({text:'下午去西湖',at:day,until:day+10*3600000,messageId:'one',scope:'a'},day);
 life.observePlan({text:'不去西湖了',at:day+1000,until:day+1000,messageId:'two',scope:'a'},day+1000);
 assert.equal(life.intentions(day+2000).length,0);
 const persona=join(path,'persona');mkdirSync(persona);writeFileSync(join(persona,'BACKSTORY.md'),'虚构人物');
 writeFileSync(join(path,'persona.md'),'人物');
 const sleep=life.claimSleep(Date.parse('2026-11-12T03:00:00+08:00'))!;
 const options=lifeOptions(sleep,path,path);assert.match(options.developerInstructions!,/dreamed/);
 assert.equal(options.model,'gpt-6-luna');assert.equal(options.reasoningEffort,'low');
 assert.equal(options.threadConfig?.web_search,'disabled');
});

test('a delivered plan is updated by identity, and an ambiguous cancellation leaves both plans intact', t => {
  const {life}=fixture(t);
  const observe = (text:string, offset:number, messageId:string, scope='private:one', cancelled=false) =>
    life.observePlan({ text, at:day+offset, until:day+offset+(cancelled?0:10*3_600_000), messageId, scope },day+offset);
  observe('下午去西湖',0,'park');
  const original=life.intentions(day)[0].id;
  observe('想买杯子',1,'cup');
  observe('算了',2,'ambiguous',undefined,true);
  assert.equal(life.intentions(day+2).length,2);
  observe('西湖改到晚上',3,'later');
  const moved=life.intentions(day+3).find(plan=>plan.id===original)!;
  assert.equal(moved.revision,1);
  assert.equal(moved.notBefore,day+10*3_600_000);
  observe('西湖改到晚上',3,'later');
  observe('不去西湖了',4,'other room','group:two',true);
  assert.equal(life.intentions(day+4).find(plan=>plan.id===original)?.revision,1);
  observe('不去西湖了',5,'cancel',undefined,true);
  assert.deepEqual(life.intentions(day+5).map(plan=>plan.subject),['杯子']);
});

test('version two weights candidates locally and gates scoped drafts and completed outcomes', t => {
  const {life,path}=fixture(t);
  life.saveDayPlan(JSON.stringify(dailyLifePlan(day,undefined,'off')),{},day);
  life.observePlan({text:'下午去西湖',at:day,until:day+9*3_600_000,messageId:'out-westlake',scope:'private:one'},day);
  const noon=day+4*3_600_000+60_000;
  const batch=life.claim(noon,true,true,2)!;
  assert.equal(batch.experienceVersion,2);
  assert.ok(batch.choices!.length<=4);
  const trip=batch.choices!.find(c=>c.source==='chat')!;
  assert.equal(trip.action,'excursion');
  mkdirSync(join(path,'persona'));
  writeFileSync(join(path,'persona','BACKSTORY.md'),'人物背景');
  assert.ok(!lifeOptions(batch,path,path).prompt.includes('private:one'));
  const reply=batch.choices!.map(choice=>choice.id===trip.id
    ? { id:choice.id, score:100, outcome:'在西湖看云，记住了这一段很安静的石栏',thread:'open',next:'想想下次要看的角度',
      feeling:'石栏旁边很安静',shareThought:'那段石栏边真安静' } : { id:choice.id, score:0 });
  assert.equal(life.settle(batch,result({nextInMinutes:60,choices:reply}),true,noon+1000),true);
  assert.equal(life.chatSnapshot('private:one','西湖','',noon+2000).recent.length,0);
  const end=noon+91*60_000;
  const own=life.chatSnapshot('private:one','西湖','',end);
  const other=life.chatSnapshot('group:two','西湖','',end);
  assert.match(own.recent[0].summary,/石栏/);
  assert.match(own.shareThought!.text,/石栏/);
  assert.equal(other.recent[0].summary,'自己去西湖逛了一趟');
  assert.equal(other.shareThought,undefined);
  assert.ok(!JSON.stringify(other).includes('石栏'));
  assert.equal(life.snapshot(end).threads?.length,1);
  life.forgetIntentionSources('group:two',['out-westlake'],end);
  assert.match(life.chatSnapshot('private:one','西湖','',end).recent[0].summary,/石栏/);
  life.forgetIntentionSources('private:one',['out-westlake'],end);
  assert.equal(life.chatSnapshot('private:one','西湖','',end).recent[0].summary,'自己去西湖逛了一趟');
  assert.equal(life.chatSnapshot('private:one','西湖','',end).shareThought,undefined);
  assert.equal(life.snapshot(end).threads?.length,0);
});

test('a legacy home thread waits until the next work action is possible, then pauses if it repeats the same result', t=>{
  const {life,path}=fixture(t);
  life.saveDayPlan(JSON.stringify(dailyLifePlan(day,undefined,'late')),{},day);
  life.tick(day);
  const db=new DatabaseSync(join(path,'life.sqlite3'));
  const topicKey='curiosity:0', outcome='在家琢磨柜台小物怎样摆放更容易被顾客看见';
  const thread={id:'thread-one',topic:'柜台小物',next:'上班时留意顾客会不会拿起收银台旁的小物',at:day-60_000,
    until:day+3*86_400_000,sourceEventId:'old',action:'curiosity',topicKey};
  const state=JSON.parse(String(db.prepare("select value from state where key='world'").get()!.value));
  state.threads=[thread];
  db.prepare("update state set value=? where key='world'").run(JSON.stringify(state));
  db.prepare('insert into events values(?,?,0,?)').run('old',thread.at,JSON.stringify({id:'old',at:thread.at,action:'curiosity',summary:outcome,topicKey}));
  db.close();
  const home=life.claim(day,true,true,2)!;
  assert.ok(home.choices!.every(choice=>!choice.threadId && choice.topicKey!==topicKey));
  const scores=(choices:NonNullable<typeof home.choices>, win:string, update:object={})=>result({nextInMinutes:45,choices:choices.map(choice=>
    choice.id===win ? {id:choice.id,score:100,...update} : {id:choice.id,score:0})});
  assert.ok(life.settle(home,scores(home.choices!,'continue'),true,day+1000));
  const at=day+5*3_600_000;
  const work=life.claim(at,true,true,2)!;
  const selected=work.choices!.find(choice=>choice.threadId===thread.id)!;
  assert.equal(selected.action,'shop_observation');
  assert.ok(life.settle(work,scores(work.choices!,selected.id,{thread:'open',outcome:outcome+'。',progress:'换了措辞而已',next:'过会儿再看'}),true,at+1000));
  const world=life.snapshot(at+2000);
  assert.equal(world.pending,undefined);
  assert.equal(world.threads?.[0].next,thread.next);
  assert.equal(world.threads?.[0].resumeAfter,at+1000+LIFE_THREAD_PAUSE_MS);
  assert.equal(world.recent.length,1);
  const suggested=diverseLifeChoices('later',['shop_observation'],[],[world.threads![0]],[],at+3_600_000);
  assert.ok(suggested.every(choice=>!choice.threadId));
  const after=diverseLifeChoices('tomorrow',['shop_observation'],[],[world.threads![0]],[],at+LIFE_THREAD_PAUSE_MS+2000);
  assert.ok(after.some(choice=>choice.threadId===thread.id));
});

test('an explicit pause also applies when the follow-up loses to an unrelated action',()=>{
  const batch = diverseLifeChoices('seed',['shop_observation','shop_break'],[],
    [{id:'t',topic:'柜台小物',next:'上班后观察顾客',action:'shop_observation',until:day+60_000}],[],day);
  const parsed=selectedLifeExperience(JSON.stringify({choices:batch.map(choice=>choice.threadId
    ? {id:choice.id,score:0,thread:'pause'} : {id:choice.id,score:choice.action==='shop_break'?100:0,thread:'none',outcome:'歇了一会儿'})}),batch,[],['t']);
  assert.equal(parsed.pauseThread,'t');
  assert.equal(parsed.proposal.action,'shop_break');
});
