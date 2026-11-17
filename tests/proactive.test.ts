import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createProactiveStore, chooseProactive, proactiveChance, proactiveDay, proactiveLifePause, readProactiveLifePause, PROACTIVE_INTERVAL, type ProactiveAttempt, type ProactiveCandidate } from '../src/proactive.js';
const H=3600000,D=24*H;
function chosenSlot(start=Date.parse('2026-11-16T09:00:00+08:00')) {
  for(let t=start;t<start+12*H;t+=PROACTIVE_INTERVAL)if(proactiveChance(`outreach:${Math.floor(t/PROACTIVE_INTERVAL)}`)<.18)return t;
  throw Error('Missing synthetic slot');
}
const now=chosenSlot();
const candidate:ProactiveCandidate={accountId:'private-a',peerId:'a',name:'合成用户',admin:true,lastInputAt:now-3*H,lastOutputAt:now-3*H,reciprocalDays:1,affection:80,pausedUntil:0,cue:'想到近况',cueKey:'private:a:in1',token:'desktop:1'};
const attempt=(change:Partial<ProactiveAttempt>={}):ProactiveAttempt=>({...candidate,id:'attempt',at:now-2*D,expiresAt:now-2*D+120000,day:proactiveDay(now-2*D),status:'sent',reason:'fixture',sentAt:now-2*D,...change});
test('local selection requires private reciprocity, quiet resources and day time; no automatic daily greeting',()=>{
  assert.equal(chooseProactive([candidate],[],now,0,50)?.peerId,'a');
  for(const c of [{...candidate,admin:false},{...candidate,lastOutputAt:0},{...candidate,lastInputAt:now-10},{...candidate,affection:-1},{...candidate,pausedUntil:now+1}])
    assert.equal(chooseProactive([c],[],now,0,50),undefined);
  assert.equal(chooseProactive([candidate],[],now,0,20),undefined);
  assert.equal(chooseProactive([candidate],[],Date.parse('2026-11-16T23:00:00+08:00'),0,80),undefined);
});
test('daily calls, daily actual sends, no response, per-person 24h and shared cue limits',()=>{
  const quiet=Array.from({length:3},(_,i)=>attempt({id:String(i),day:proactiveDay(now),at:now-5*H,status:'quiet'}));
  assert.equal(chooseProactive([candidate],quiet.slice(0,2),now,0,50)?.peerId,'a','third decision still available');
  assert.equal(chooseProactive([candidate],quiet,now,0,50),undefined);
  assert.equal(chooseProactive([candidate],quiet.map(a=>({...a,status:'failed'})),now,0,50),undefined,'failed decisions still spend quota');
  assert.equal(chooseProactive([candidate],quiet.map(a=>({...a,day:proactiveDay(now-D)})),now,0,50)?.peerId,'a','previous day does not spend today quota');
  const sends=['b','c'].map(peerId=>attempt({peerId,day:proactiveDay(now),cueKey:peerId}));
  assert.equal(chooseProactive([candidate],sends,now,0,50),undefined);
  assert.equal(chooseProactive([candidate],[attempt({sentAt:now-2*H,cueKey:'old'})],now,0,50),undefined);
  assert.equal(chooseProactive([{...candidate,lastInputAt:now-3*D}],[attempt({cueKey:'old'})],now,0,50),undefined);
  assert.equal(chooseProactive([candidate],[attempt({peerId:'other'})],now,0,50),undefined);
  assert.equal(chooseProactive([candidate],[attempt({status:'quiet',at:now-H})],now,0,50),undefined);
  assert.equal(chooseProactive([candidate],[attempt({status:'uncertain',peerId:'other',cueKey:'other'})],now,0,50),undefined);
  assert.equal(chooseProactive([candidate],[attempt({cueKey:'old'})],now,0,50)?.peerId,'a');
});
test('proactive contact avoids sleep, current work and commutes but permits breaks and ordinary leisure',()=>{
  const activity={text:'当前活动',source:'simulated_routine',since:now-60000,until:now+60000,energyMode:'work'};
  assert.equal(proactiveLifePause({activity},now),undefined,'scheduled work alone is not busy');
  for(const action of ['shop_moment','shop_observation','budget','commute_moment','rest']) {
    const pending={action,startedAt:now-60000,endsAt:now+60000};
    assert.ok(proactiveLifePause({pending},now),action);
    assert.equal(proactiveLifePause({pending:{...pending,endsAt:now}},now),undefined,'finished activity no longer blocks');
    assert.equal(proactiveLifePause({pending:{...pending,startedAt:now+1}},now),undefined,'future activity does not block');
  }
  for(const action of ['shop_break','music','meal','walk'])
    assert.equal(proactiveLifePause({pending:{action,startedAt:now-1,endsAt:now+1}},now),undefined,action);
  for(const a of [{...activity,source:'simulated_commute'}, {...activity,energyMode:'commute'}, {...activity,source:'life_action'}])
    assert.equal(proactiveLifePause({activity:a},now),'busy_activity');
  assert.equal(proactiveLifePause({activity:{...activity,source:'life_action',energyMode:'rest'}},now),undefined);
  for(const time of ['23:30','07:59','08:59','22:00']) {
    const at=Date.parse(`2026-11-16T${time}:00+08:00`);
    assert.equal(proactiveLifePause({awareness:{lastSpokeAt:at,awakeUntil:at+H}},at),'sleep_or_quiet_hours','brief waking does not authorize proactive contact');
  }
});
test('delivery checks read current life state without advancing the heartbeat',t=>{
  const root=mkdtempSync(join(tmpdir(),'proactive-life-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  assert.equal(readProactiveLifePause(root,now),undefined);
  const db=new DatabaseSync(join(root,'life.sqlite3'));t.after(()=>db.close());
  db.exec('CREATE TABLE state(key TEXT PRIMARY KEY,value TEXT)');
  const save=(value:unknown)=>db.prepare("INSERT OR REPLACE INTO state VALUES('world',?)").run(JSON.stringify(value));
  save({pending:{action:'shop_break',startedAt:now-1,endsAt:now+H}});
  assert.equal(readProactiveLifePause(root,now),undefined);
  save({pending:{action:'budget',startedAt:now-1,endsAt:now+H}});
  assert.equal(readProactiveLifePause(root,now),'busy_activity','newly busy while generation runs is visible');
  assert.equal(readProactiveLifePause(root,now+H),undefined);
});
test('restarts keep the due time, spending reservation and recipient opt-out',t=>{
  const root=mkdtempSync(join(tmpdir(),'proactive-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const a=createProactiveStore(root);assert.equal(a.due(now-PROACTIVE_INTERVAL),false);
  const b=createProactiveStore(root);assert.equal(b.due(now),true);assert.equal(a.due(now),false);
  b.preference('a',false,now-10);assert.equal(a.reserve([candidate],now,0,50),undefined);
  b.preference('a',true,now-11);assert.equal(a.reserve([candidate],now,0,50),undefined,'older preferences cannot overwrite opt-out');
  b.preference('a',true,now);const first=a.reserve([candidate],now,0,50)!;assert.ok(first);
  assert.equal(b.reserve([candidate],now,0,50),undefined,'durable pending reservation excludes concurrent claims');
  b.update(first.id,{status:'quiet'});assert.equal(a.list()[0].status,'quiet');assert.equal(b.reserve([candidate],now,0,50),undefined);
});
