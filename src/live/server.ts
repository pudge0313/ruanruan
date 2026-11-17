import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createLiveService } from './service.js';
import { LIVE_DIRECTORY, readLiveConfig, readLiveCredentials, saveLiveConfig, secretEqual } from './config.js';
import { normalizeLiveInput } from './store.js';
import { closeLiveModelConnections, type LiveModelRunner } from './model.js';

function json(response:ServerResponse,status:number,value:unknown){
  response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  response.end(JSON.stringify(value));
}
async function body(request:IncomingMessage){
  const chunks:Buffer[]=[];let size=0;
  for await(const part of request){const chunk=Buffer.from(part);size+=chunk.length;if(size>65536)throw Error('请求过大');chunks.push(chunk);}
  const text=Buffer.concat(chunks).toString('utf8');
  if(!text.trim())return {};
  try{return JSON.parse(text);}catch{throw Error('请求不是有效JSON');}
}
export function createLiveHttpServer(directory=LIVE_DIRECTORY,runner?:LiveModelRunner){
  const service=createLiveService(directory,runner);
  const server=createServer(async(request,response)=>{
    let release:(()=>void)|undefined;
    try{
      const url=new URL(request.url??'/', 'http://localhost'),path=url.pathname;
      if(request.method==='GET'&&['/health','/v1/health'].includes(path))return json(response,200,{ok:true,...service.status()});
      const credentials=readLiveCredentials(directory),token=/^Bearer (.+)$/u.exec(request.headers.authorization??'')?.[1]??'';
      const admin=secretEqual(token,credentials.adminToken),client=credentials.clients.find(client=>secretEqual(token,client.token));
      if(!admin&&!client)return json(response,401,{error:'需要有效的接入凭据'});
      if(path.startsWith('/v1/admin/')){
        if(!admin)return json(response,403,{error:'此入口仅供后台管理员使用'});
        if(path==='/v1/admin/config'){
          if(request.method==='GET')return json(response,200,readLiveConfig(directory));
          if(request.method==='PUT'){
            const value=await body(request),old=readLiveConfig(directory);
            const allowed=['logic','policy','generation','review','maxReplyChars','maxSentenceChars','maxPending','proactive'];
            const next={...old};for(const key of allowed)if(Object.hasOwn(value,key))(next as any)[key]=value[key];
            saveLiveConfig(next,directory);return json(response,200,{ok:true,effective:'next_request'});
          }
        }
        const viewer=/^\/v1\/admin\/viewers\/([^/]+)$/u.exec(path);
        if(viewer){
          const value=request.method==='GET'?Object.fromEntries(url.searchParams):await body(request),userId=decodeURIComponent(viewer[1]);
          const target=value.client_id??credentials.clients[0].id;
          if(!credentials.clients.some(c=>c.id===target))throw Error('未知的接入客户端');
          const t=normalizeLiveInput({message:'后台人物卡',user_id:userId,room_id:value.room_id,platform:value.platform,nickname:value.nickname},target);
          if(request.method==='GET')return json(response,200,{user_id:userId,profile:service.store.viewer(t)??{}});
          if(request.method==='PUT'){
            if(value.preferredName!==undefined&&(typeof value.preferredName!=='string'||value.preferredName.length>128))throw Error('称呼无效');
            if(value.notes!==undefined&&(!Array.isArray(value.notes)||value.notes.length>12||value.notes.some((s:any)=>typeof s!=='string'||s.length>1000)))throw Error('备注无效');
            if(value.instructions!==undefined&&(typeof value.instructions!=='string'||value.instructions.length>2000))throw Error('相处规则无效');
            const patch={...(value.preferredName!==undefined?{preferredName:value.preferredName}:{}),
              ...(value.notes!==undefined?{notes:value.notes}:{}),...(value.instructions!==undefined?{instructions:value.instructions}:{})};
            return json(response,200,{ok:true,profile:service.store.setViewer(t,patch)});
          }
          if(request.method==='DELETE')return json(response,200,{ok:true,profile:service.store.forgetViewer(t)});
        }
        return json(response,404,{error:'未找到后台接口'});
      }
      if(!client)return json(response,403,{error:'请使用直播接入凭据调用对话接口'});
      if(request.method==='POST'&&['/v1/chat','/v1/live/reply'].includes(path)){
        const value=await body(request),stream=value.stream===true;
        // Validate before starting an event stream; message is the only required
        // body field and an explicit stream:false always receives JSON.
        normalizeLiveInput(value,client.id);
        const buffered:any[]=[];let ready=false,done=false;
        const send=(event:any)=>{
          if(!ready){buffered.push(event);return;}
          if(response.destroyed||response.writableEnded)return;
          if(event.type==='done')done=true;
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        };
        const handle=service.submit(value,client.id,stream?send:()=>{});release=handle.release;
        response.once('close',handle.release);
        if(stream){response.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache','X-Accel-Buffering':'no'});
          response.flushHeaders();ready=true;for(const event of buffered)send(event);}
        try{
          const result=await handle.promise;
          if(!response.destroyed){if(stream){if(!done)send({type:'done',...result});response.end();}else json(response,200,result);}
        }catch(error){
          if(!response.destroyed){const text=error instanceof Error?error.message:'回复失败';
            if(stream){if(!response.writableEnded)response.end();}else json(response,503,{error:text,request_id:handle.turn.id});}
        }
        return;
      }
      if(request.method==='POST'&&path==='/v1/live/feedback')return json(response,200,service.feedback(await body(request),client.id));
      if(request.method==='POST'&&path==='/v1/live/control')return json(response,200,service.control(await body(request),client.id));
      const cancel=/^\/v1\/live\/turns\/([^/]+)\/cancel$/u.exec(path);
      if(request.method==='POST'&&cancel)return json(response,200,{ok:service.cancel(cancel[1],client.id)});
      return json(response,404,{error:'未找到接口'});
    }catch(error){if(!response.headersSent)json(response,400,{error:error instanceof Error?error.message:'请求未完成'});else response.end();}
    finally{release?.();}
  });
  return {server,service,async close(){await service.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
    if(!runner)await closeLiveModelConnections();}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const config=readLiveConfig(),app=createLiveHttpServer();
  app.server.listen(config.port,config.host,()=>console.log(JSON.stringify({service:'ruanruan-live-api',host:config.host,port:config.port,review:config.review.mode})));
  let stopping=false;const stop=async()=>{if(stopping)return;stopping=true;await app.close();};
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
}
