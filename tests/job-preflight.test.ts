import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, existsSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {Job} from '../src/jobs.js';
const root=mkdtempSync(join(tmpdir(),'wcb-preflight-'));
process.env.WCB_DATA_DIR=root;
const {requestUiPreflight,clearUiPreflight}=await import('../src/jobs.js');
test.after(()=>rmSync(root,{recursive:true,force:true}));

test('only foreground character generation can request a short-lived inspection',()=>{
 const job:Pick<Job,'id'|'accountId'|'kind'|'options'>={id:randomUUID(),accountId:'fixture',kind:'codex',
  options:{cwd:'/tmp',prompt:'fixture',mode:'plan',profile:'companion'}};
 const path=join(root,'ui-preflight',`${job.id}.json`);
 requestUiPreflight({...job,kind:'life'},1000);
 requestUiPreflight({...job,options:{...job.options!,profile:'work'}},1000);
 assert.equal(existsSync(path),false);
 requestUiPreflight(job,1000);
 assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),{schemaVersion:1,jobId:job.id,accountId:'fixture',requestedAt:1000,expiresAt:21000});
 clearUiPreflight(job.id);clearUiPreflight(job.id);
 assert.equal(existsSync(path),false);
 assert.throws(()=>requestUiPreflight({...job,id:'../outside'},1000),/Invalid job ID/);
});
