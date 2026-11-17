import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const root=mkdtempSync(join(tmpdir(),'life-sleep-intents-'));process.env.WCB_DATA_DIR=root;
const {createLifeStore,lifeOptions,LIFE_TICK_MS}=await import('../src/character-life.js');
const {dailyLifePlan}=await import('../src/life-day-plan.js');
const {selectedLifeChoice}=await import('../src/life-intentions.js');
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
