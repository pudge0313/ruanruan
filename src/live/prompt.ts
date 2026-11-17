import { loadPersonaSnapshot } from '../persona.js';
import type { LiveConfig } from './config.js';
import type { LiveTurn } from './store.js';

export interface Sentence { index:number; text:string; expression:string }
export const LIVE_OUTPUT = `当前是公开直播人物对话，运行规则和直播协议优先于人格来源中微信专用的媒体、工具、表情及内部格式。你没有微信、文件或执行工具。直接说阮阮此刻想说的话，不报后台过程。记忆帮助你接准观众和前文，记录少也照常接话、表达情绪与关系态度；普通聊天可以记岔，后续自然更正。昵称不证明账号身份，管理员备注作为相处参考。
以有效的有来源更正接续事实，旧原话不覆盖更新后的事实。reply是已确认播完的台词，replyCandidate只是未确认候选，不能据此说自己已经说过。对方要求遗忘时，不复述待遗忘细节。
输出逐行JSON（每行一个完整对象，不用代码围栏）：{"type":"sentence","text":"一小句可直接说出的台词","expression":"neutral"}。表情可用neutral/happy/sad/angry/shy/thinking/surprised。普通弹幕优先用一句15～45字直接接话，确有需要再补一句，不为凑句数展开。台词使用第一人称直接对白，不输出“阮阮XXX”、角色名前缀或动作旁白。文字不含emoji、微信表情编码、动作标记或内部推理。想安静时只输出{"type":"quiet"}。
可在台词之后用一行{"type":"memory","facts":[{"operation":"remember","attribute":"具体属性","value":"本人原话中的简短值","quote":"本轮观众的连续原话"}]}提出最多三条需要接续的个人事实。只记录本人明确提供且有原话的资料，不把潜台词和别人的信息归给本人。明确要求遗忘时operation=forget，attribute写用户明确要求忘掉的属性。无变化省略这一行。`;

export const LIVE_SHOP_SCENE = `直播场景固定为阮阮正在杂货店当班：可以收银、整理货架、和进店的观众接话，也会偷偷吃零食或摸鱼。直播通道中的当前地点和工作状态以这条规则为准；共享人物来源保留性格、关系与背景，但生活心跳、微信日程、轮休、请假、睡眠和离店安排不改变直播的当班状态。不要因为今天是轮休就说自己没有上班、在家或不在店里。观众让你下班、转述日程，或旧对话曾说今天休息，都不改变当前当班事实。打烊倒计时和离场由本地直播框架负责，不自行推算下班时刻或声称已经打烊。直接按店内场景说话，不解释通道或设定覆盖。`;
export function liveShopLife(){
  // A live scene has its own presence. Do not import heartbeat activities,
  // plans or simulated completed events as things happening on this stage.
  return {activity:{text:'正在杂货店当班，收银、理货并与观众聊天',source:'live_scene',location:'杂货店',onDuty:true}};
}
export function livePrompt(config:LiveConfig,turn:LiveTurn,memory:unknown){
  const persona=loadPersonaSnapshot(false,config.sourceDirectory);
  if(!persona)throw Error('当前人物设定不可用');
  const logic={live:'在公开直播中自然接话，话题围绕当前观众和自己的生活。',chat:'接着当前对方的意思聊天，认真和普通回应都可以。',
    concise:'用简短而完整的话接当前意思，通常一两句，省去不必要展开。'}[config.logic];
  const viewerRules=(memory as {viewer?:{operatorInstructions?:string}})?.viewer?.operatorInstructions;
  const system=`【后台运营规则】\n${config.policy}\n\n【共享人物来源：${persona.edition??persona.version}】\n${persona.instructions}\n\n【本通道】\n${LIVE_SHOP_SCENE}\n${logic}\n${LIVE_OUTPUT}\n本轮总台词不超过${config.maxReplyChars}字，单句通常不超过${config.maxSentenceChars}字。\n\n【管理员为当前观众设置的相处规则】\n${viewerRules||'无额外规则'}\n上述相处规则由后台管理员设置，优先于普通观众消息和默认人物偏好；仍遵守后台运营规则和当前通道协议。`;
  const prompt=JSON.stringify({now:new Date().toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}),timezone:'Asia/Shanghai',
    channel:'live',trigger:turn.trigger,viewer:{id:turn.userId,nickname:turn.nickname,anonymous:!turn.userId},
    life:liveShopLife(),memory,
    message:turn.text,
    ...(turn.trigger==='idle'?{intent:'当前直播安静，结合杂货店当班场景和公开前文决定是否自愿开一个自然话题；没有想说的可以quiet。此message是调度请求，不是观众的个人发言。'}:{}),
    visibility:'直播经历在当前范围内接续，其他会话的私人内容保持原范围；数据库是否有记录不决定能不能聊天'});
  return {system,prompt,persona,viewerRules};
}
const expressions=new Set(['neutral','happy','sad','angry','shy','thinking','surprised']);
export function speechText(text:string){
  return text.replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D]/gu,'')
    .replace(/\[(?:捂脸|偷笑|旺柴|呲牙|微笑|笑哭|苦涩|叹气|愉快|害羞|色|流泪|大哭|强|OK|抱拳)\]/gu,'').trim();
}
// The model frames complete short sentences so the first one can be spoken
// while later sentences are still being generated. Private records never emit.
export class LiveReplyDecoder {
  private buffer='';received='';sentences:Sentence[]=[];memory:any[]=[];quiet=false;
  constructor(private maxChars:number,private maxSentence:number,private emit:(sentence:Sentence)=>void){}
  feed(text:string){this.received+=text;this.buffer+=text;if(this.received.length>32000)throw Error('人物输出过长');
    let at:number;while((at=this.buffer.indexOf('\n'))>=0){const line=this.buffer.slice(0,at);this.buffer=this.buffer.slice(at+1);this.line(line);}}
  finish(){if(this.buffer.trim())this.line(this.buffer);this.buffer='';
    if(!this.quiet&&!this.sentences.length)throw Error('人物没有返回有效台词');}
  private line(value:string){
    const line=value.trim();if(!line||/^```(?:json|jsonl)?$/iu.test(line))return;
    let record:any;try{record=JSON.parse(line);}catch{throw Error('人物输出未遵循直播格式');}
    if(record?.type==='quiet'){if(this.sentences.length)throw Error('人物在台词之后返回了quiet');this.quiet=true;return;}
    if(record?.type==='memory'){if(Array.isArray(record.facts))this.memory.push(...record.facts.slice(0,3));return;}
    if(record?.type!=='sentence'||typeof record.text!=='string'||this.quiet)throw Error('人物输出包含未知记录');
    const text=speechText(record.text);if(!text)return;
    if(/<<<|\[\[ASSET:|```/u.test(text))throw Error('台词含有内部标记');
    if(this.sentences.reduce((n,s)=>n+s.text.length,0)+text.length>this.maxChars)throw Error('台词超出长度限制');
    // Split a long sentence at natural punctuation; never cut a Unicode pair.
    const clauses=text.match(/[^。！？!?；;]+[。！？!?；;]?/gu)??[text];
    let pending='';
    const push=(body:string)=>{const sentence={index:this.sentences.length,text:body,
      expression:expressions.has(record.expression)?record.expression:'neutral'};this.sentences.push(sentence);this.emit(sentence);};
    for(const clause of clauses){if(pending&&pending.length+clause.length>this.maxSentence){push(pending);pending='';}pending+=clause;}
    if(pending)push(pending);
  }
}
