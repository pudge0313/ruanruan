import type {CharacterUpdate} from './character-turn.js';

type ObjectValue=Record<string,any>;
const object=(value:unknown):ObjectValue=>value&&typeof value==='object'&&!Array.isArray(value)?value as ObjectValue:{};
const query=(text:string,update?:CharacterUpdate)=>text+'\n'+JSON.stringify(update?.state??[]);

// Use the actor's exact snapshot. Omitted domains are not evidence against a
// claim; the facts-only reviewer still needs a direct, cited contradiction.
export function reviewLifeEvidence(value:unknown,text:string,update?:CharacterUpdate) {
  const life=object(value),q=query(text,update),selected:ObjectValue={};
  if(/钱|元|块|工资|发薪|薪水|房租|余额|存款|存钱|花费|买|购物|消费|扣费|付款|支付|预算|生活费|账/u.test(q))selected.finance=life.metrics?.finance;
  if(/排班|班次|上班|下班|早班|晚班|中班|当班|轮班|休息日|休假|周[一二三四五六日天]|星期|工作时间|值班/u.test(q))selected.weekPlan=life.weekPlan;
  if(/天气|下雨|晴|阴天|气温|温度|刮风|下雪|湿度/u.test(q))selected.weather=life.weather;
  if(/现在|这会儿|刚刚|正在|刚才|我在|出门|回家|到家|吃|睡|醒|散步|逛|去了|出游|上班|下班/u.test(q)||update?.state?.some(row=>['activity','plan','keyplan'].includes(row.key))) {
    selected.activity=life.activity;selected.routinePlan=life.routinePlan;selected.awareness=life.awareness;
    selected.plans=life.dayPlan;
  }
  if(/(?:体力|心情|精力).{0,8}\d|\d.{0,8}(?:体力|心情|精力)/u.test(q)) {
    selected.energy=life.metrics?.energy;selected.mood=life.metrics?.mood;
  }
  return selected;
}

export function compactReviewContext(source:ObjectValue,text:string,update?:CharacterUpdate,cross=false) {
  // Current input and clock are stored once in factBasis, whose stable JSON
  // pointers remain the reviewer's citation targets.
  const context:ObjectValue={},q=query(text,update),facts=object(source.facts);
  if(source.facts) {
    const state=object(facts.state),selected:ObjectValue={};
    const interaction=object(state.interaction),relevant:ObjectValue={};
    for(const row of update?.state??[])if(Object.hasOwn(interaction,row.key))relevant[row.key]=interaction[row.key];
    if(update?.relationship?.length)relevant.relationship=interaction.relationship;
    if(Object.keys(relevant).length)selected.interaction=relevant;
    if(state.boundaries)selected.boundaries=state.boundaries;
    if(/照片|图片|视频|表情|拍|发图|发照/u.test(q)) {
      selected.sentMedia=state.sentMedia;selected.pendingImages=state.pendingImages;
    }
    context.facts={timezone:facts.timezone,state:selected,notes:facts.notes,facts:facts.facts,
      recalled:facts.recalled,events:facts.events,recent:facts.recent,references:facts.references,
      ...(cross?{publicContext:facts.publicContext}:{}),
      ...(facts.room?{room:{roomId:facts.room.roomId,focus:facts.room.focus,messages:facts.room.messages}}:{})};
  } else {
    context.timezone=source.timezone;context.recent=source.recent;
  }
  // Explicit recall is already scoped and source-labelled by the host. Keep it
  // intact rather than replacing an unfamiliar memory with an absence claim.
  for(const key of ['recalledMemory','recalledRoomContext','fishingEvidence','inputImageCount'])
    if(source[key]!==undefined)context[key]=source[key];
  return context;
}
