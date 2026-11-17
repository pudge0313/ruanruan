import {createHash} from 'node:crypto';
import {LIFE_ACTIONS} from './life-actions.js';

export interface LifeIntention {id:string;text:string;at:number;notBefore:number;until:number;action?:string}
export interface LifeChoice {id:string;action:string|null;text:string;source:'chat'|'routine';randomFactor:number;allowedActions?:string[]}
export function isSelfLifeIntention(text:string) {
  return !/微信|转账|密码|身份证|住址|医院|你|您|网友|朋友|同学|见面|约会|约饭|(?:去|到|在).{1,12}家|给(?!自己|家里).{1,20}(?:买|带|送|挑)|(?:和|跟|陪|带|约).{0,20}(?:他|她|去|来|吃|逛)/u.test(text);
}
export function intentionAction(text:string) {
  if(!isSelfLifeIntention(text))return;
  if(/西湖|公园|湖边|游玩|出去玩|出门玩/u.test(text))return 'excursion';
  if(/散步|走走|逛逛|出门逛/u.test(text))return 'walk';
  if(/买|购物|挑.{0,8}(?:杯|衣|东西)/u.test(text))return 'shopping';
  if(/吃|做饭|煮|烤肉/u.test(text))return 'meal';
  if(/听歌|音乐/u.test(text))return 'music';
  if(/休息|躺|窝着/u.test(text))return 'rest';
  if(/看看|研究|琢磨/u.test(text))return 'curiosity';
}
export function intentionWindow(text:string,at:number,until:number) {
  const date=new Date(at+8*3600000),midnight=Date.parse(`${date.toISOString().slice(0,10)}T00:00:00+08:00`);
  const day=midnight+(/明天/u.test(text)?86400000:0);
  const hour=/下午/u.test(text)?13:/晚上|今晚/u.test(text)?19:/中午/u.test(text)?12:/早上|上午/u.test(text)?8:undefined;
  return {notBefore:Math.max(at,hour===undefined?day:day+hour*3600000),until};
}
export function lifeChoices(seed:string,available:string[],plans:LifeIntention[],now:number):LifeChoice[] {
  const rows:Omit<LifeChoice,'randomFactor'>[]=[{id:'continue',action:null,text:'继续当前安排',source:'routine'},
    ...available.map(action=>({id:action,action,text:LIFE_ACTIONS[action].text,source:'routine' as const})),
    ...plans.filter(plan=>plan.notBefore<=now&&plan.until>now&&(!plan.action||available.includes(plan.action)))
      .map(plan=>({id:plan.id,action:plan.action??null,allowedActions:available,text:plan.text,source:'chat' as const}))];
  return rows.map(row=>({...row,randomFactor:(85+createHash('sha256').update(seed+':'+row.id).digest().readUInt32BE(0)%31)/100}));
}
export function selectedLifeChoice(raw:string,choices:LifeChoice[]) {
  const value=JSON.parse(raw.trim().replace(/^```(?:json)?\s*/u,'').replace(/\s*```$/u,''));
  if(!Array.isArray(value.preferences)||value.preferences.length!==choices.length)throw Error('Life choices need one preference per candidate');
  const scores=new Map<string,number>();
  for(const row of value.preferences) {
    if(!row||scores.has(row.id)||!choices.some(choice=>choice.id===row.id)||!Number.isFinite(row.score)||row.score<0||row.score>100)throw Error('Invalid life preference');
    scores.set(row.id,row.score);
  }
  const selected=choices.find(choice=>choice.id===value.selectedId);
  const maximum=Math.max(...choices.map(choice=>scores.get(choice.id)!*choice.randomFactor));
  const actionMatches=selected?.source==='chat'?typeof value.action==='string'&&selected.allowedActions?.includes(value.action):selected?.action===value.action;
  if(!selected||scores.get(selected.id)!*selected.randomFactor<maximum-1e-7||!actionMatches)throw Error('Life proposal did not select the highest weighted preference');
  return {selected,scores:Object.fromEntries(scores),weightedScore:Number((scores.get(selected.id)!*selected.randomFactor).toFixed(2))};
}
