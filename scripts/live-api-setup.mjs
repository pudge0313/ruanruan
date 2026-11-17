#!/usr/bin/env node
// Creates private API configuration. It never prints or exports the admin key.
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { defaultLiveConfig, readLiveCredentials, saveLiveConfig } from '../dist-live/src/live/config.js';

const {values}=parseArgs({options:{source:{type:'string'},data:{type:'string'},host:{type:'string'},port:{type:'string'},
  client:{type:'string',default:'windows-live'},'client-token-file':{type:'string'}}});
const directory=resolve(values.data??join(homedir(),'.ruanruan-live'));
mkdirSync(directory,{recursive:true,mode:0o700});chmodSync(directory,0o700);
const configPath=join(directory,'config.json');
const config=existsSync(configPath)?JSON.parse(readFileSync(configPath,'utf8')):defaultLiveConfig(values.source);
if(values.source)config.sourceDirectory=resolve(values.source);
if(values.host)config.host=values.host;
if(values.port)config.port=Number(values.port);
saveLiveConfig(config,directory);
const credentialsPath=join(directory,'credentials.json');
const credentials=existsSync(credentialsPath)?readLiveCredentials(directory):{adminToken:randomBytes(32).toString('hex'),clients:[]};
if(!/^[a-z0-9_-]{1,64}$/u.test(values.client))throw Error('Invalid client ID');
let client=credentials.clients.find(client=>client.id===values.client);
if(!client){client={id:values.client,token:randomBytes(32).toString('hex')};credentials.clients.push(client);}
writeFileSync(credentialsPath,JSON.stringify(credentials,null,2)+'\n',{mode:0o600});chmodSync(credentialsPath,0o600);
if(values['client-token-file']){
  const target=resolve(values['client-token-file']);mkdirSync(dirname(target),{recursive:true});
  writeFileSync(target,client.token+'\n',{mode:0o600});chmodSync(target,0o600);
}
console.log(JSON.stringify({directory,host:config.host,port:config.port,client:client.id,
  tokenExported:!!values['client-token-file'],review:config.review.mode,transport:config.generation.transport,model:config.generation.model}));
