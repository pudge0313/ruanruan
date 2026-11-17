import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sleepStatus,readSleepStatus,createSleepInbox} from '../src/sleep-policy.js';
const at=(time:string)=>Date.parse('2026-11-11T'+time+':00+08:00');

test('night policy stops at wakeup and respects an actual delivered conversation',()=>{
 assert.equal(sleepStatus(at('23:00')).sleeping,true);
 assert.equal(sleepStatus(at('07:59')).sleeping,true);
 assert.equal(sleepStatus(at('08:00')).sleeping,false);
 assert.equal(sleepStatus(at('22:59')).sleeping,false);
 const woke={awareness:{lastSpokeAt:at('01:00'),awakeUntil:at('01:10')}};
 assert.equal(sleepStatus(at('01:05'),woke).sleeping,false);
 assert.equal(sleepStatus(at('01:11'),woke).sleeping,true);
 assert.equal(sleepStatus(at('01:05'),woke).groupsSince,at('01:00'));
 assert.equal(sleepStatus(at('09:00'),woke).groupsSince,at('08:00'));
});

test('night wakeup counts three distinct same-person messages and survives a restart',t=>{
 const root=mkdtempSync(join(tmpdir(),'sleep-inbox-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const now=at('01:00'),inbox=createSleepInbox(root);
 assert.equal(readSleepStatus(root,now).sleeping,true);
 assert.deepEqual(inbox.accept('a','one','1',now,now),[]);
 assert.deepEqual(inbox.accept('a','two','2',now,now),[]);
 assert.deepEqual(inbox.accept('a','one','1',now,now),[]);
 assert.deepEqual(createSleepInbox(root).accept('a','one','3',now+1000,now+1000),[]);
 assert.deepEqual(inbox.accept('a','one','4',now+2000,now+2000),['1','3','4']);
 assert.deepEqual(inbox.accept('a','one','4',now+2000,now+2000),[]);
 assert.deepEqual(inbox.accept('a','one','5',now+3000,now+3000),[]);
 assert.deepEqual(inbox.accept('a','one','6',now+4000,now+4000),[]);
 assert.deepEqual(inbox.accept('a','one','7',now+5000,now+5000),['5','6','7']);
 assert.deepEqual(inbox.accept('a','two','old',now-301000,now),[]);
 assert.deepEqual(inbox.accept('a','two','future',now+5000,now),[]);
});
