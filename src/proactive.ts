import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, openSync, closeSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sleepStatus } from './sleep-policy.js';

export const PROACTIVE_INTERVAL = 15 * 60000;
export const PROACTIVE_DAILY_DECISIONS = 3;
const HOUR=3600000, DAY=24*HOUR;
interface ProactiveLife {
  awareness?: {lastSpokeAt:number;awakeUntil:number};
  activity?: {text:string;source:string;since:number;until:number;energyMode?:string};
  pending?: {action:string;startedAt:number;endsAt:number};
}
export function proactiveLifePause(world:ProactiveLife|undefined,now:number):string|undefined {
  const hour=new Date(now+8*HOUR).getUTCHours();
  if(hour<9||hour>=22||sleepStatus(now,world).sleeping)return 'sleep_or_quiet_hours';
  const pending=world?.pending,activity=world?.activity;
  if(pending&&pending.startedAt<=now&&pending.endsAt>now) {
    if(pending.action==='rest')return 'resting';
    if(['shop_moment','shop_observation','budget','commute_moment'].includes(pending.action))return 'busy_activity';
  }
  // A work schedule alone is not evidence of being busy. A concrete current
  // work action or commute is; an explicit shop break remains available.
  if(activity&&activity.since<=now&&activity.until>now
    &&(activity.source==='simulated_commute'
      ||activity.source==='simulated_routine'&&activity.energyMode==='commute'
      ||activity.source!=='simulated_routine'&&activity.energyMode==='work'))return 'busy_activity';
}
export function readProactiveLifePause(directory:string,now=Date.now()):string|undefined {
  const path=join(directory,'life.sqlite3');
  if(!existsSync(path))return proactiveLifePause(undefined,now);
  let db:DatabaseSync|undefined;
  try {
    db=new DatabaseSync(path,{readOnly:true});db.exec('PRAGMA busy_timeout=100');
    const row=db.prepare("SELECT value FROM state WHERE key='world'").get();
    return proactiveLifePause(row?JSON.parse(String(row.value)):undefined,now);
  } catch {return 'life_state_unavailable';} finally {db?.close();}
}
export const proactiveDay=(at:number)=>new Date(at+8*HOUR).toISOString().slice(0,10);
export interface ProactiveCandidate {
  accountId:string; peerId:string; name:string; admin:boolean; lastInputAt:number; lastOutputAt:number;
  reciprocalDays:number; affection:number; pausedUntil:number; cue:string; cueKey:string; token:string;
}
export interface ProactiveAttempt extends ProactiveCandidate {
  id:string; at:number; day:string; expiresAt:number; status:'generating'|'reviewing'|'sending'|'sent'|'quiet'|'cancelled'|'failed'|'uncertain';
  reason:string; text?:string; sentAt?:number; model?:string; persona?:string;
  usage?:{inputTokens:number;outputTokens:number;cachedInputTokens:number};
}
export function proactiveChance(key:string):number {
  return createHash('sha256').update(key).digest().readUInt32BE(0)/0x100000000;
}
export function chooseProactive(candidates:ProactiveCandidate[],attempts:ProactiveAttempt[],now:number,mood:number,energy:number) {
  const hour=new Date(now+8*HOUR).getUTCHours(),today=attempts.filter(a=>a.day===proactiveDay(now));
  if(hour<9||hour>=22||energy<25||mood< -35||today.length>=PROACTIVE_DAILY_DECISIONS
    ||today.filter(a=>['sending','sent','uncertain'].includes(a.status)).length>=2
    ||attempts.some(a=>['generating','reviewing','sending','uncertain'].includes(a.status)))return;
  const slot=Math.floor(now/PROACTIVE_INTERVAL);
  // One stable draw per quarter hour; restarting cannot reroll the same slot.
  if(proactiveChance(`outreach:${slot}`)>Math.max(.08,Math.min(.30,.18+mood/1000+(energy-50)/1000)))return;
  return candidates.filter(c=>{
    if(!c.token||!c.lastInputAt||!c.lastOutputAt||now-Math.max(c.lastInputAt,c.lastOutputAt)<2*HOUR
      ||now-c.lastInputAt>30*DAY||c.pausedUntil>now||c.affection<0||(!c.admin&&c.reciprocalDays<3))return false;
    const own=attempts.filter(a=>a.peerId===c.peerId),lastSent=own.filter(a=>a.status==='sent').sort((a,b)=>(b.sentAt??b.at)-(a.sentAt??a.at))[0];
    if(lastSent&&(now-(lastSent.sentAt??lastSent.at)<DAY||c.lastInputAt<=(lastSent.sentAt??lastSent.at)))return false;
    if(own.some(a=>now-a.at<4*HOUR))return false;
    return !attempts.some(a=>a.cueKey===c.cueKey&&['sent','sending','uncertain'].includes(a.status));
  }).map(c=>({c,score:Math.min(c.affection,120)/120+Math.min(c.reciprocalDays,10)/10
    +Math.min((now-Math.max(c.lastInputAt,c.lastOutputAt))/DAY,3)*.2
    +(c.cue? .5:0)+proactiveChance(`${slot}:${c.peerId}`)})).sort((a,b)=>b.score-a.score)[0]?.c;
}
export function createProactiveStore(directory:string) {
  mkdirSync(directory,{recursive:true,mode:0o700});const path=join(directory,'proactive.sqlite3');
  try{closeSync(openSync(path,'wx',0o600));}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
  function use<T>(fn:(db:DatabaseSync)=>T):T {
    const db=new DatabaseSync(path);try{db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY,at INTEGER NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS preferences(peer TEXT PRIMARY KEY,enabled INTEGER NOT NULL,at INTEGER NOT NULL);`);
      return fn(db);
    }finally{db.close();}
  }
  const rows=(db:DatabaseSync)=>db.prepare('SELECT payload FROM attempts ORDER BY at DESC').all().map(r=>JSON.parse(String(r.payload)) as ProactiveAttempt);
  const list=()=>use(rows);
  function update(id:string,change:Partial<ProactiveAttempt>) {use(db=>{
    const row=db.prepare('SELECT payload FROM attempts WHERE id=?').get(id);if(!row)throw Error('Unknown proactive attempt');
    db.prepare('UPDATE attempts SET payload=? WHERE id=?').run(JSON.stringify({...JSON.parse(String(row.payload)),...change,id}),id);
  });}
  function due(now:number) {return use(db=>{
    db.exec('BEGIN IMMEDIATE');try{
      const row=db.prepare("SELECT value FROM meta WHERE key='next'").get();
      if(row&&Number(row.value)>now){db.exec('COMMIT');return false;}
      // On first installation wait one full interval before considering contact.
      db.prepare("INSERT OR REPLACE INTO meta VALUES('next',?)").run(String(now+PROACTIVE_INTERVAL));db.exec('COMMIT');return !!row;
    }catch(e){db.exec('ROLLBACK');throw e;}
  });}
  function reserve(candidates:ProactiveCandidate[],now:number,mood:number,energy:number) {return use(db=>{
    db.exec('BEGIN IMMEDIATE');try{
      const available=candidates.filter(c=>db.prepare('SELECT enabled FROM preferences WHERE peer=?').get(c.peerId)?.enabled!==0);
      const candidate=chooseProactive(available,rows(db),now,mood,energy);
      if(!candidate){db.exec('COMMIT');return;}
      const attempt:ProactiveAttempt={...candidate,id:`wcc-proactive-${randomUUID()}`,at:now,day:proactiveDay(now),expiresAt:now+120000,status:'generating',reason:'等待一次主动联系判断'};
      db.prepare('INSERT INTO attempts VALUES(?,?,?)').run(attempt.id,now,JSON.stringify(attempt));db.exec('COMMIT');return attempt;
    }catch(e){db.exec('ROLLBACK');throw e;}
  });}
  function preference(peer:string,enabled:boolean,at:number) {use(db=>db.prepare('INSERT INTO preferences VALUES(?,?,?) ON CONFLICT(peer) DO UPDATE SET enabled=excluded.enabled,at=excluded.at WHERE excluded.at>preferences.at').run(peer,enabled?1:0,at));}
  return {path,list,update,due,reserve,preference};
}
