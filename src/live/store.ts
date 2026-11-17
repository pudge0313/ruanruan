import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createMemoryFactStore, type MemoryScope } from '../memory-fact-store.js';
import { redactForgotten } from '../memory-recall.js';

export interface LiveTurn {
  id:string; requestId:string; client:string; room:string; session:string; platform:string;
  userId?:string; nickname?:string; text:string; trigger:'chat'|'idle'|'enter'; origin:string;
  created:number; status:string; result?:any; error?:string;
}
export interface LiveSentence { index:number; text:string; expression:string; state:string }
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id=(value:unknown,name:string,fallback='')=>{
  if(value===undefined||value===null||value==='')return fallback;
  if(typeof value==='number'&&!Number.isSafeInteger(value))throw Error(name+'必须使用字符串');
  if(!['string','number'].includes(typeof value))throw Error(name+'无效');
  const text=String(value).trim();if(text.length>250||/[\x00-\x1f]/u.test(text))throw Error(name+'无效');return text||fallback;
};
export function normalizeLiveInput(body:any,client:string):LiveTurn {
  if(!body||typeof body!=='object'||Array.isArray(body))throw Error('请提交JSON对象');
  const event=body.event&&typeof body.event==='object'&&!Array.isArray(body.event)?body.event:{};
  const text=body.message??event.text;
  if(typeof text!=='string'||!text.trim()||text.length>4000)throw Error('message必填，需为1～4000字的字符串');
  if(body.stream!==undefined&&typeof body.stream!=='boolean')throw Error('stream需为布尔值');
  const trigger=body.trigger??(event.type==='idle'?'idle':event.type==='enter'?'enter':'chat');
  if(!['chat','idle','enter'].includes(trigger))throw Error('不支持的对话触发类型');
  const userId=id(body.user_id??body.viewer_id??event.user_id,'user_id');
  const room=id(body.room_id??event.room_id??event.web_room_id,'room_id','default');
  return {id:randomUUID(),requestId:id(body.request_id??body.message_id??event.event_id,'request_id',randomUUID()),client,
    room,
    session:id(body.session_id??body.conversation_id,'session_id','default'),
    platform:id(body.platform??event.platform,'platform','douyin'),userId:trigger==='idle'?undefined:userId||undefined,
    nickname:id(body.nickname??event.nickname,'nickname')||undefined,text:text.trim(),trigger,
    origin:id(body.origin??event.origin,'origin',/^test(?:[-_:]|$)|^测试/u.test(room)||userId==='test-user'?'test':'api'),created:Date.now(),status:'pending'};
}
export function createLiveStore(directory:string) {
  mkdirSync(directory,{recursive:true,mode:0o700});const path=join(directory,'live.sqlite3');
  closeSync(openSync(path,'a',0o600));const db=new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS turns(id TEXT PRIMARY KEY,client TEXT NOT NULL,request_id TEXT NOT NULL,fingerprint TEXT NOT NULL,
      room TEXT NOT NULL,session TEXT NOT NULL,platform TEXT NOT NULL,user_id TEXT,created INTEGER NOT NULL,value TEXT NOT NULL,
      UNIQUE(client,room,request_id));
    CREATE INDEX IF NOT EXISTS viewer_history ON turns(client,room,platform,user_id,created DESC);
    CREATE INDEX IF NOT EXISTS room_history ON turns(client,room,created DESC);
    CREATE TABLE IF NOT EXISTS parts(turn_id TEXT NOT NULL,seq INTEGER NOT NULL,value TEXT NOT NULL,PRIMARY KEY(turn_id,seq));
    CREATE TABLE IF NOT EXISTS viewers(client TEXT NOT NULL,room TEXT NOT NULL,platform TEXT NOT NULL,user_id TEXT NOT NULL,
      nickname TEXT,value TEXT NOT NULL,PRIMARY KEY(client,room,platform,user_id));
    CREATE TABLE IF NOT EXISTS sessions(client TEXT NOT NULL,room TEXT NOT NULL,session TEXT NOT NULL,value TEXT NOT NULL,
      PRIMARY KEY(client,room,session));
    CREATE TABLE IF NOT EXISTS forgotten(client TEXT,room TEXT,platform TEXT,user_id TEXT,quote TEXT,at INTEGER);
  `);
  const facts=createMemoryFactStore(join(directory,'memory'));
  const scope=(t:LiveTurn):MemoryScope=>({kind:'group',id:JSON.stringify(['live',t.client,t.room])});
  const subject=(t:LiveTurn)=>'live_person_'+hash([t.client,t.platform,t.userId]).slice(0,24);
  const decode=(row:any):LiveTurn|undefined=>row?JSON.parse(String(row.value)):undefined;
  const key=(t:Pick<LiveTurn,'client'|'room'|'session'>)=>[t.client,t.room,t.session];
  function get(turnId:string,client:string){return decode(db.prepare('SELECT value FROM turns WHERE id=? AND client=?').get(turnId,client));}
  function save(t:LiveTurn){db.prepare('UPDATE turns SET value=? WHERE id=? AND client=?').run(JSON.stringify(t),t.id,t.client);return t;}
  function session(t:Pick<LiveTurn,'client'|'room'|'session'>):{paused:boolean;lastActivity:number;lastIdle:number} {
    const row=db.prepare('SELECT value FROM sessions WHERE client=? AND room=? AND session=?').get(...key(t));
    return row?JSON.parse(String(row.value)):{paused:false,lastActivity:0,lastIdle:0};
  }
  function saveSession(t:Pick<LiveTurn,'client'|'room'|'session'>,value:ReturnType<typeof session>){
    db.prepare('INSERT OR REPLACE INTO sessions VALUES(?,?,?,?)').run(...key(t),JSON.stringify(value));
  }
  function begin(t:LiveTurn){
    const fingerprint=hash([t.room,t.session,t.platform,t.userId,t.text,t.trigger,t.origin]);
    const old=db.prepare('SELECT fingerprint,value FROM turns WHERE client=? AND room=? AND request_id=?').get(t.client,t.room,t.requestId);
    if(old){if(old.fingerprint!==fingerprint)throw Error('request_id已用于另一条消息');return {turn:JSON.parse(String(old.value)) as LiveTurn,duplicate:true};}
    db.prepare('INSERT INTO turns VALUES(?,?,?,?,?,?,?,?,?,?)').run(t.id,t.client,t.requestId,fingerprint,t.room,t.session,t.platform,t.userId??null,t.created,JSON.stringify(t));
    if(t.trigger!=='idle'){const s=session(t);s.lastActivity=t.created;saveSession(t,s);}
    return {turn:t,duplicate:false};
  }
  function parts(turnId:string):LiveSentence[]{return db.prepare('SELECT value FROM parts WHERE turn_id=? ORDER BY seq').all(turnId).map(row=>JSON.parse(String(row.value)));}
  function part(t:LiveTurn,sentence:LiveSentence){db.prepare('INSERT OR IGNORE INTO parts VALUES(?,?,?)').run(t.id,sentence.index,JSON.stringify(sentence));}
  function feedback(t:LiveTurn,index:number|undefined,state:string,performanceId?:string){
    if(!['synthesizing','ready','playing','completed','interrupted','failed'].includes(state))throw Error('不支持的播放状态');
    const rows=parts(t.id).filter(p=>index===undefined||p.index===index);
    if(!rows.length)throw Error('找不到对应台词');
    for(const p of rows){
      if(['completed','interrupted','failed'].includes(p.state))continue;
      p.state=state;db.prepare('UPDATE parts SET value=? WHERE turn_id=? AND seq=?').run(JSON.stringify({...p,performanceId}),t.id,p.index);
    }
    return parts(t.id);
  }
  function viewer(t:LiveTurn):any {
    if(!t.userId||t.origin==='test')return undefined;
    const row=db.prepare('SELECT value FROM viewers WHERE client=? AND room=? AND platform=? AND user_id=?').get(t.client,t.room,t.platform,t.userId);
    return row?JSON.parse(String(row.value)):undefined;
  }
  function setViewer(t:LiveTurn,patch:{preferredName?:string;notes?:string[];instructions?:string;forgetBefore?:number}) {
    if(!t.userId)throw Error('个人记忆需要稳定user_id');
    const value={...viewer(t),...patch};
    db.prepare('INSERT OR REPLACE INTO viewers VALUES(?,?,?,?,?,?)').run(t.client,t.room,t.platform,t.userId,t.nickname??'',JSON.stringify(value));return value;
  }
  function context(t:LiveTurn){
    const card=viewer(t),old=db.prepare('SELECT value FROM turns WHERE client=? AND room=? AND rowid<(SELECT rowid FROM turns WHERE id=?) ORDER BY rowid DESC LIMIT 12')
      .all(t.client,t.room,t.id).map(decode).filter((r):r is LiveTurn=>!!r&&r.origin!=='test'&&r.created>(viewer(r)?.forgetBefore??0)
        &&(r.trigger!=='idle'||parts(r.id).some(part=>part.state==='completed')));
    const personal=t.userId&&t.origin!=='test'?db.prepare('SELECT value FROM turns WHERE client=? AND room=? AND platform=? AND user_id=? AND rowid<(SELECT rowid FROM turns WHERE id=?) ORDER BY rowid DESC LIMIT 6')
      .all(t.client,t.room,t.platform,t.userId,t.id).map(decode).filter((r):r is LiveTurn=>!!r&&r.origin!=='test'&&r.created>(card?.forgetBefore??0)):[];
    const tombstones=db.prepare('SELECT quote,at FROM forgotten WHERE client=? AND room=?')
      .all(t.client,t.room).map(row=>({id:'forgotten',text:String(row.quote),at:new Date(Number(row.at)).toISOString()}));
    const project=(r:LiveTurn)=>({id:r.id,at:new Date(r.created).toISOString(),speaker:r.trigger==='idle'?'阮阮（主动话题）':r.nickname??(r.userId?'已识别观众':'匿名观众'),
      sameViewer:!!t.userId&&r.platform===t.platform&&r.userId===t.userId,
      message:r.trigger==='idle'?undefined:redactForgotten(r.text,tombstones,r.created).slice(0,1600),
      reply:redactForgotten(parts(r.id).filter(p=>p.state==='completed').map(p=>p.text).join(''),tombstones,r.created),
      delivery:r.status,replyCandidate:redactForgotten(r.result?.text?.slice(0,1200)??'',tombstones,r.created)});
    const factQuery={scope:scope(t),subjectIds:[subject(t)]};
    const personalFacts=t.userId&&t.origin!=='test'?[...new Map([
      ...facts.documents({...factQuery,query:t.text,limit:6}),...facts.documents({...factQuery,limit:4})
    ].map(fact=>[fact.id,fact])).values()].slice(0,8):[];
    return {viewer:t.userId&&t.origin!=='test'?{id:subject(t),name:card?.preferredName||t.nickname,
      operatorNotes:card?.notes??[],operatorInstructions:card?.instructions??'',lastSeen:personal[0]?.created,
      recentExchanges:personal.slice().reverse().map(project),facts:personalFacts}
      :{anonymous:true,guidance:'匿名消息可能来自不同人，只接公开前文，不声称认出本人或建立个人熟悉关系'},
      publicRecent:old.slice().reverse().map(r=>({...project(r),replyCandidate:undefined}))};
  }
  function remember(t:LiveTurn,updates:any[]){
    if(!t.userId||t.origin==='test'||t.trigger!=='chat')return;
    for(const value of updates.slice(0,3)){
      if(typeof value?.attribute!=='string'||!value.attribute.trim()||value.attribute.length>120)continue;
      if(value.operation==='forget'){
        if(!/忘|别记|删除|不要存/u.test(t.text)||!t.text.includes(value.attribute))continue;
        const old=facts.search({scope:scope(t),subjectIds:[subject(t)],query:value.attribute,limit:20}).filter(row=>row.attribute===value.attribute);
        for(const row of old)db.prepare('INSERT INTO forgotten VALUES(?,?,?,?,?,?)').run(t.client,t.room,t.platform,t.userId,row.source.quote,Date.now());
        facts.forget({scope:scope(t),subjectIds:[subject(t)],attributes:[value.attribute],recordedAt:new Date().toISOString(),eventId:t.id});
      }else if((value.operation===undefined||value.operation==='remember')&&typeof value.quote==='string'&&value.quote.trim()&&value.quote.length<=500&&t.text.includes(value.quote)){
        const known=facts.search({scope:scope(t),subjectIds:[subject(t)],query:value.attribute,limit:12}).find(row=>row.attribute===value.attribute&&row.assertion==='fact');
        const correcting=!!known&&/更正|改成|不是|不再|现在|以后/u.test(t.text);
        facts.upsert({scope:scope(t),subjectId:subject(t),subjectName:t.nickname,attribute:value.attribute,
          value:typeof value.value==='string'&&value.value.length<=2000&&value.value.trim()&&t.text.includes(value.value)?value.value:value.quote,
          assertion:'fact',source:{messageId:t.id,quote:value.quote,at:new Date(t.created).toISOString()},
          ...(correcting?{supersedes:known!.id}:{}),allowReintroduce:/记住|记下来/u.test(t.text)});
      }
    }
  }
  function idleAllowed(t:LiveTurn,minSeconds:number,maxPerHour:number){
    const s=session(t);if(s.paused)return false;
    if(t.created-Math.max(s.lastActivity,s.lastIdle)<minSeconds*1000)return false;
    const count=Number(db.prepare("SELECT COUNT(*) n FROM turns WHERE client=? AND room=? AND created>? AND json_extract(value,'$.trigger')='idle' AND json_extract(value,'$.status') NOT IN ('skipped','pending')")
      .get(t.client,t.room,t.created-3600000)?.n??0);
    return count<maxPerHour;
  }
  function forgetViewer(t:LiveTurn){
    if(!t.userId)throw Error('个人记忆需要稳定user_id');
    const old=facts.search({scope:scope(t),subjectIds:[subject(t)],includeHistory:true,limit:1000});
    for(const row of old)db.prepare('INSERT INTO forgotten VALUES(?,?,?,?,?,?)').run(t.client,t.room,t.platform,t.userId,row.source.quote,Date.now());
    if(old.length)facts.forget({scope:scope(t),subjectIds:[subject(t)],ids:old.map(row=>row.id),recordedAt:new Date().toISOString(),eventId:'admin:'+randomUUID()});
    return setViewer(t,{forgetBefore:Date.now(),notes:[],instructions:'',preferredName:''});
  }
  return {path,begin,get,save,parts,part,feedback,viewer,setViewer,forgetViewer,context,remember,session,saveSession,idleAllowed,
    byRequest(requestId:string,client:string,room?:string){
      const rows=room?db.prepare('SELECT value FROM turns WHERE client=? AND room=? AND request_id=?').all(client,room,requestId)
        :db.prepare('SELECT value FROM turns WHERE client=? AND request_id=? LIMIT 2').all(client,requestId);
      return rows.length===1?decode(rows[0]):undefined;
    },
    interrupted(){for(const row of db.prepare("SELECT value FROM turns WHERE json_extract(value,'$.status') IN ('pending','running')").all()){
      const t=decode(row)!;t.status='interrupted';t.error='服务重启，原任务未重跑';save(t);}},
    close(){db.close();}};
}
