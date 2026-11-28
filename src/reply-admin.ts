import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadReplyPolicy, saveReplyPolicy } from './desktop/reply-policy.js';
import { secretEqual } from './live/config.js';
import { listConversations, messagesFor } from './desktop/reply-log.js';

// Admin UI binds loopback only; access goes through the SSH tunnel, and the
// token comes from the service environment rather than any file path.
const PORT = 8790, HOST = '127.0.0.1';
const TOKEN = process.env.RUANRUAN_ADMIN_TOKEN ?? '';

function authorized(request: IncomingMessage): boolean {
    const token = /^Bearer (.+)$/u.exec(request.headers.authorization ?? '')?.[1] ?? '';
    return TOKEN.length > 0 && secretEqual(token, TOKEN);
}
function json(response: ServerResponse, code: number, value: unknown): void {
    const text = JSON.stringify(value);
    response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
    response.end(text);
}
function fail(response: ServerResponse, code: number, message: string, detail?: string): void {
    console.error(`admin ${code}: ${detail ?? message}`);
    json(response, code, { error: message });
}
async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text.trim()) return {};
    try {
        const value = JSON.parse(text);
        return value && typeof value === 'object' ? value as Record<string, unknown> : {};
    } catch { throw Error('请求不是有效JSON'); }
}

// The page keeps the token in localStorage and sends it as a Bearer header.
const PAGE_MANAGE = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>阮阮 · 回复管理</title><style>
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,'Microsoft YaHei',sans-serif;background:#f4f5f7;color:#24292f}
header{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:14px 20px;background:#fff;border-bottom:1px solid #e1e4e8;position:sticky;top:0}
h1{font-size:17px;margin:0}
#global{display:flex;align-items:center;gap:10px}
.badge{display:inline-block;padding:2px 10px;border-radius:10px;font-size:12px}
.badge.ok{background:#dcf5e0;color:#1a7f37}
.badge.paused{background:#ffe7e5;color:#cf222e}
.badge.private{background:#e7efff;color:#0969da}
.badge.group{background:#f3e8ff;color:#8250df}
button{font:inherit;cursor:pointer;border:1px solid #d0d7de;border-radius:6px;background:#fff;padding:6px 14px}
button:hover{background:#f6f8fa}
button.primary{background:#1f883d;color:#fff;border-color:#1f883d}
button.danger{background:#cf222e;color:#fff;border-color:#cf222e}
main{max-width:860px;margin:20px auto;padding:0 16px}
#toolbar{display:flex;align-items:center;gap:12px;margin-bottom:12px}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e1e4e8;border-radius:8px;overflow:hidden}
th,td{padding:10px 12px;text-align:left;border-bottom:1px solid #eef0f3;font-size:14px}
th{background:#fafbfc;color:#57606a;font-weight:600}
tr:last-child td{border-bottom:none}
td.count{color:#57606a}
button.mode.paused{color:#cf222e;border-color:#ffc1bc;background:#fff8f7}
button.del{color:#cf222e;border-color:transparent;background:none}
button.del:hover{background:#ffe7e5}
.empty{color:#8b949e;text-align:center;padding:26px!important}
#login{max-width:340px;margin:80px auto;background:#fff;border:1px solid #e1e4e8;border-radius:10px;padding:28px;text-align:center}
#login input{width:100%;padding:9px 10px;margin:14px 0;border:1px solid #d0d7de;border-radius:6px;font:inherit}
#toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);padding:9px 18px;border-radius:8px;color:#fff;font-size:14px}
#toast.ok{background:#1f883d}#toast.bad{background:#cf222e}
.hint{color:#8b949e;font-size:12px;margin-top:10px}
.nav{display:flex;gap:6px;margin-left:18px}
a.tab{padding:6px 16px;border-radius:6px;font-size:14px;color:#57606a;text-decoration:none}
a.tab:hover{background:#f6f8fa}
a.tab.active{background:#1f883d;color:#fff}
</style></head><body>
<header><h1>阮阮 · 管理中心</h1><nav class="nav"><a class="tab active" href="/">人员管理</a><a class="tab" href="/messages">回复消息</a></nav><div id="global"><span id="globalState" class="badge ok">加载中</span><button id="globalBtn" hidden></button></div></header>
<div id="login" hidden><strong>需要管理令牌</strong><br>
<input type="password" id="tokenInput" placeholder="管理令牌" autocomplete="off">
<button class="primary" id="loginBtn">进入</button>
<div class="hint">管理令牌由部署者保存在服务凭据配置里</div></div>
<main id="app" hidden><div id="toolbar"><button id="refresh">刷新</button><span class="hint" id="updatedAt"></span></div>
<table><thead><tr><th>联系人 / 群</th><th>类型</th><th>回复状态</th><th>已拦截</th><th></th></tr></thead><tbody id="rows"></tbody></table></main>
<div id="toast" hidden></div>
<script>
const $=id=>document.getElementById(id);
let token=localStorage.getItem('rrAdminToken')||'';
function toast(msg,bad){const t=$('toast');t.textContent=msg;t.className=bad?'bad':'ok';t.hidden=false;setTimeout(()=>{t.hidden=true;},3000);}
function req(path,method,payload){
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest();
    xhr.open(method||'GET',path);
    xhr.setRequestHeader('Authorization','Bearer '+token);
    xhr.onload=()=>{let v={};try{v=JSON.parse(xhr.responseText);}catch(e){}
      if(xhr.status>=200&&xhr.status<300)resolve(v);else{if(xhr.status===401){token='';localStorage.removeItem('rrAdminToken');$('login').hidden=false;$('app').hidden=true;}reject(Error(v.error||('HTTP '+xhr.status)));}};
    xhr.onerror=()=>reject(Error('网络错误'));
    xhr.send(payload?JSON.stringify(payload):null);
  });
}
async function load(){
  try{
    const data=await req('/api/policy');
    $('login').hidden=true;$('app').hidden=false;
    renderGlobal({paused:data.globalPaused});
    renderList(data.contacts||[]);
    $('updatedAt').textContent='更新于 '+new Date().toLocaleTimeString();
  }catch(e){toast(e.message,true);}
}
function renderGlobal(input){
  const paused=input.paused, s=$('globalState'), b=$('globalBtn');b.hidden=false;
  s.textContent=paused?'全局回复已暂停':'全局回复正常';
  s.className='badge '+(paused?'paused':'ok');
  b.textContent=paused?'恢复全部回复':'暂停全部回复';
  b.className=paused?'primary':'danger';
  b.onclick=async()=>{if(!confirm(paused?'恢复所有联系人的回复？':'暂停全部回复？阮阮将不回复任何私聊和群消息，主动联系也会停止。'))return;
    try{await req('/api/global','POST',{paused:!paused});toast(paused?'已恢复全部回复':'已暂停全部回复');load();}catch(e){toast(e.message,true);}};
}
function renderList(contacts){
  const tb=$('rows');tb.innerHTML='';
  if(!contacts.length){tb.innerHTML='<tr><td colspan="5" class="empty">暂无记录。有人给阮阮发消息来后，这里会自动出现联系人和群。</td></tr>';return;}
  contacts.sort((a,b)=>a.kind===b.kind?a.name.localeCompare(b.name,'zh'):(a.kind==='private'?-1:1));
  for(const c of contacts){
    const tr=document.createElement('tr');
    tr.innerHTML='<td class="name"></td><td><span class="badge '+(c.kind==='group'?'group':'private')+'">'+(c.kind==='group'?'群聊':'私聊')+'</span></td>'
      +'<td><button class="mode '+(c.mode==='pause'?'paused':'')+'">'+(c.mode==='pause'?'已暂停 · 点击恢复':'回复中 · 点击暂停')+'</button></td>'
      +'<td class="count">'+c.blockedCount+'</td><td><button class="del">移除</button></td>';
    tr.querySelector('.name').textContent=c.name;
    tr.querySelector('.mode').onclick=async()=>{try{await req('/api/mode','POST',{conversationId:c.id,mode:c.mode==='pause'?'allow':'pause'});toast(c.mode==='pause'?'已恢复回复':'已暂停回复');load();}catch(e){toast(e.message,true);}}
    tr.querySelector('.del').onclick=async()=>{if(!confirm('移除「'+c.name+'」的记录？下次来信会重新登记为允许回复。'))return;
      try{await req('/api/remove','POST',{conversationId:c.id});load();}catch(e){toast(e.message,true);}}
    tb.appendChild(tr);
  }
}
$('loginBtn').onclick=()=>{
  const v=$('tokenInput').value.trim();
  if(!v)return toast('请输入管理令牌',true);
  const xhr=new XMLHttpRequest();
  xhr.open('GET','/api/policy');
  xhr.setRequestHeader('Authorization','Bearer '+v);
  xhr.onload=()=>{if(xhr.status===200){token=v;localStorage.setItem('rrAdminToken',v);load();}else toast('令牌无效',true);};
  xhr.send();
};
$('refresh').onclick=load;
if(token)load();else $('login').hidden=false;
setInterval(()=>{if(token&&!$('app').hidden)load();},10000);
</script></body></html>`;

const PAGE_MESSAGES = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>阮阮 · 回复消息</title><style>
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,'Microsoft YaHei',sans-serif;background:#f4f5f7;color:#24292f}
header{display:flex;align-items:center;gap:12px;padding:14px 20px;background:#fff;border-bottom:1px solid #e1e4e8;position:sticky;top:0}
h1{font-size:17px;margin:0}
.nav{display:flex;gap:6px;margin-left:18px}
a.tab{padding:6px 16px;border-radius:6px;font-size:14px;color:#57606a;text-decoration:none}
a.tab:hover{background:#f6f8fa}
a.tab.active{background:#1f883d;color:#fff}
.badge{display:inline-block;padding:2px 10px;border-radius:10px;font-size:12px}
.badge.private{background:#e7efff;color:#0969da}
.badge.group{background:#f3e8ff;color:#8250df}
#login{max-width:340px;margin:80px auto;background:#fff;border:1px solid #e1e4e8;border-radius:10px;padding:28px;text-align:center}
#login input{width:100%;padding:9px 10px;margin:14px 0;border:1px solid #d0d7de;border-radius:6px;font:inherit}
button{font:inherit;cursor:pointer;border:1px solid #d0d7de;border-radius:6px;background:#fff;padding:6px 14px}
button:hover{background:#f6f8fa}
button.primary{background:#1f883d;color:#fff;border-color:#1f883d}
main{display:flex;gap:14px;max-width:1060px;margin:16px auto;padding:0 16px;height:calc(100vh - 120px)}
#side{width:280px;flex-shrink:0;display:flex;flex-direction:column;gap:8px}
#filters{display:flex;gap:6px}
#filters button{padding:5px 12px;font-size:13px}
#filters button.on{background:#1f883d;color:#fff;border-color:#1f883d}
#convList{overflow-y:auto;background:#fff;border:1px solid #e1e4e8;border-radius:8px;flex:1}
.conv{padding:11px 14px;border-bottom:1px solid #eef0f3;cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:8px}
.conv:hover{background:#f6f8fa}
.conv.sel{background:#e7efff}
.conv .cname{font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
.conv .ctime{font-size:11px;color:#8b949e;flex-shrink:0}
#chat{flex:1;display:flex;flex-direction:column;background:#fff;border:1px solid #e1e4e8;border-radius:8px;overflow:hidden}
#chatTitle{padding:11px 16px;border-bottom:1px solid #e1e4e8;font-size:15px;font-weight:600;background:#fafbfc;display:flex;justify-content:space-between;align-items:center}
#msgs{flex:1;overflow-y:auto;padding:14px 18px;display:flex;flex-direction:column}
.day{align-self:center;font-size:11px;color:#8b949e;background:#f0f1f3;padding:2px 12px;border-radius:10px;margin:8px 0}
.msg{display:flex;flex-direction:column;margin:5px 0;max-width:74%}
.msg.in{align-self:flex-start;align-items:flex-start}
.msg.out{align-self:flex-end;align-items:flex-end}
.meta{font-size:11px;color:#8b949e;margin-bottom:2px}
.bubble{padding:8px 12px;border-radius:10px;font-size:14px;white-space:pre-wrap;word-break:break-word}
.msg.in .bubble{background:#fff;border:1px solid #e1e4e8}
.msg.out .bubble{background:#95ec69}
.empty{color:#8b949e;text-align:center;padding:30px 0}
.hint{color:#8b949e;font-size:12px}
#toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);padding:9px 18px;border-radius:8px;color:#fff;font-size:14px}
#toast.ok{background:#1f883d}#toast.bad{background:#cf222e}
</style></head><body>
<header><h1>阮阮 · 管理中心</h1><nav class="nav"><a class="tab" href="/">人员管理</a><a class="tab active" href="/messages">回复消息</a></nav><span class="hint">管理员可查看全部私聊与群聊记录</span></header>
<div id="login" hidden><strong>需要管理令牌</strong><br>
<input type="password" id="tokenInput" placeholder="管理令牌" autocomplete="off">
<button class="primary" id="loginBtn">进入</button></div>
<main id="app" hidden>
<div id="side"><div id="filters"><button data-k="all" class="on">全部</button><button data-k="private">私聊</button><button data-k="group">群聊</button></div>
<div id="convList"><div class="empty">加载中</div></div></div>
<div id="chat"><div id="chatTitle"><span id="chatName">选择一个会话</span><button id="refresh">刷新</button></div>
<div id="msgs"><div class="empty">暂无消息记录</div></div></div>
</main>
<div id="toast" hidden></div>
<script>
const $=id=>document.getElementById(id);
let token=localStorage.getItem('rrAdminToken')||'';
let currentId='',currentName='',filterKind='all',conversations=[];
function toast(msg,bad){const t=$('toast');t.textContent=msg;t.className=bad?'bad':'ok';t.hidden=false;setTimeout(()=>{t.hidden=true;},3000);}
function req(path){
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest();
    xhr.open('GET',path);
    xhr.setRequestHeader('Authorization','Bearer '+token);
    xhr.onload=()=>{let v={};try{v=JSON.parse(xhr.responseText);}catch(e){}
      if(xhr.status>=200&&xhr.status<300)resolve(v);else{if(xhr.status===401){token='';localStorage.removeItem('rrAdminToken');$('login').hidden=false;$('app').hidden=true;}reject(Error(v.error||('HTTP '+xhr.status)));}};
    xhr.onerror=()=>reject(Error('网络错误'));
    xhr.send(null);
  });
}
function fmt(at){if(!at)return'';const d=new Date(at);const now=new Date();
  const time=d.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
  return d.toDateString()===now.toDateString()?time:(d.getMonth()+1)+'/'+d.getDate()+' '+time;}
function renderList(){
  const box=$('convList');box.innerHTML='';
  const items=conversations.filter(c=>filterKind==='all'||c.kind===filterKind);
  if(!items.length){box.innerHTML='<div class="empty">暂无会话</div>';return;}
  for(const c of items){
    const row=document.createElement('div');
    row.className='conv'+(c.conversationId===currentId?' sel':'');
    row.innerHTML='<span class="cname"></span><span class="badge '+(c.kind==='group'?'group':'private')+'">'+(c.kind==='group'?'群':'私')+'</span><span class="ctime"></span>';
    row.querySelector('.cname').textContent=c.name;
    row.querySelector('.ctime').textContent=fmt(c.lastAt);
    row.onclick=()=>{currentId=c.conversationId;currentName=c.name;renderList();loadMessages();};
    box.appendChild(row);
  }
}
function renderMessages(msgs){
  const box=$('msgs');box.innerHTML='';
  const list=msgs.slice().sort((a,b)=>a.at-b.at);
  let lastDay='';
  for(const m of list){
    const d=new Date(m.at),day=d.getFullYear()+'/'+(d.getMonth()+1)+'/'+d.getDate();
    if(day!==lastDay){lastDay=day;const div=document.createElement('div');div.className='day';div.textContent=day;box.appendChild(div);}
    const row=document.createElement('div');row.className='msg '+m.direction;
    const meta=document.createElement('div');meta.className='meta';
    meta.textContent=(m.direction==='in'?m.sender:'阮阮')+'  '+fmt(m.at);
    const bubble=document.createElement('div');bubble.className='bubble';bubble.textContent=m.text||'(空)';
    row.appendChild(meta);row.appendChild(bubble);box.appendChild(row);
  }
  if(!list.length){box.innerHTML='<div class="empty">该会话暂无消息记录</div>';}
  box.scrollTop=box.scrollHeight;
}
async function loadList(){
  const data=await req('/api/conversations');
  conversations=data.conversations||[];
  renderList();
}
async function loadMessages(){
  if(!currentId)return;
  $('chatName').textContent=currentName;
  const data=await req('/api/messages?conversationId='+encodeURIComponent(currentId));
  renderMessages(data.messages||[]);
}
async function refresh(){
  try{
    await loadList();
    if(currentId)await loadMessages();
  }catch(e){toast(e.message,true);}
}
for(const b of document.querySelectorAll('#filters button')){
  b.onclick=()=>{document.querySelectorAll('#filters button').forEach(x=>x.classList.remove('on'));
  b.classList.add('on');filterKind=b.getAttribute('data-k');renderList();};
}
$('loginBtn').onclick=()=>{
  const v=$('tokenInput').value.trim();
  if(!v)return toast('请输入管理令牌',true);
  const xhr=new XMLHttpRequest();
  xhr.open('GET','/api/conversations');
  xhr.setRequestHeader('Authorization','Bearer '+v);
  xhr.onload=()=>{if(xhr.status===200){token=v;localStorage.setItem('rrAdminToken',v);refresh();$('login').hidden=true;$('app').hidden=false;}else toast('令牌无效',true);};
  xhr.send();
};
$('refresh').onclick=refresh;
if(token){refresh();$('app').hidden=false;}else $('login').hidden=false;
setInterval(()=>{if(token&&!$('app').hidden)refresh();},10000);
</script></body></html>`;

export function createAdminServer(): void {
    const server = createServer(async (request, response) => {
        try {
            const url = new URL(request.url ?? '/', 'http://localhost'), path = url.pathname;
            if (request.method === 'GET' && path === '/') {
                response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(PAGE_MANAGE) });
                return response.end(PAGE_MANAGE);
            }
            if (request.method === 'GET' && path === '/messages') {
                response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(PAGE_MESSAGES) });
                return response.end(PAGE_MESSAGES);
            }
            if (!authorized(request)) return fail(response, 401, '需要管理令牌');
            if (request.method === 'GET' && path === '/api/conversations') {
                const policy = loadReplyPolicy();
                const conversations = listConversations().map(item => {
                    const contact = policy.contacts[item.conversationId];
                    return { ...item, mode: contact?.mode ?? 'allow', blockedCount: contact?.blockedCount ?? 0 };
                });
                return json(response, 200, { globalPaused: policy.globalPaused, conversations });
            }
            if (request.method === 'GET' && path === '/api/messages') {
                const id = url.searchParams.get('conversationId') ?? '';
                if (!id) return fail(response, 400, '参数不完整', 'messages without conversationId');
                const limitRaw = Number(url.searchParams.get('limit') ?? 200);
                const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 500) : 200;
                return json(response, 200, { conversationId: id, messages: messagesFor(id, limit) });
            }
            if (request.method === 'GET' && path === '/api/policy') {
                const policy = loadReplyPolicy();
                return json(response, 200, { globalPaused: policy.globalPaused, contacts: Object.entries(policy.contacts).map(([id, contact]) => ({ id, ...contact })) });
            }
            const payload = request.method === 'POST' ? await body(request) : undefined;
            if (request.method === 'POST' && path === '/api/mode') {
                const id = String(payload?.conversationId ?? ''), mode = String(payload?.mode ?? '');
                if (!id || (mode !== 'allow' && mode !== 'pause')) return fail(response, 400, '参数不完整', `mode request for ${id}`);
                const policy = loadReplyPolicy(), contact = policy.contacts[id];
                if (!contact) return fail(response, 404, '联系人不存在', `unknown conversation ${id}`);
                contact.mode = mode;
                contact.updatedAt = Date.now();
                saveReplyPolicy(policy);
                return json(response, 200, { ok: true, effective: 'next_message' });
            }
            if (request.method === 'POST' && path === '/api/global') {
                const policy = loadReplyPolicy();
                policy.globalPaused = payload?.paused === true;
                saveReplyPolicy(policy);
                return json(response, 200, { ok: true, globalPaused: policy.globalPaused, effective: 'next_message' });
            }
            if (request.method === 'POST' && path === '/api/remove') {
                const id = String(payload?.conversationId ?? '');
                if (!id) return fail(response, 400, '参数不完整', 'remove without id');
                const policy = loadReplyPolicy();
                if (!policy.contacts[id]) return fail(response, 404, '联系人不存在', `unknown conversation ${id}`);
                delete policy.contacts[id];
                saveReplyPolicy(policy);
                return json(response, 200, { ok: true });
            }
            return fail(response, 404, '未知接口', `${request.method} ${path}`);
        } catch (error) {
            return fail(response, 400, '请求处理失败', error instanceof Error ? error.message : String(error));
        }
    });
    server.listen(PORT, HOST, () => console.log(`Reply admin listening on http://${HOST}:${PORT}`));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) createAdminServer();
