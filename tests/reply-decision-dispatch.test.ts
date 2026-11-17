import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'reply-decision-dispatch-'));
process.env.WCB_DATA_DIR = root;
delete process.env.WCB_CODEX_RUNTIME_SOCKET;
const {createJob, writeStatus} = await import('../src/jobs.js');
const {watchJob} = await import('../src/main.js');
test.after(() => rmSync(root, {recursive: true, force: true}));

for (const failed of [false, true]) test(`decision ${failed ? 'failure' : 'silence'} finishes without send, recovery, or thread rotation`, async () => {
  const account: any = {accountId: 'decision-' + failed, userId: 'peer', transport: 'desktop', entryRole: 'character'};
  const session: any = {workingDirectory: root, state: 'processing', queuePaused: true,
    threadId: 'preserved-reply-thread', rotateBeforeNext: false, chatMode: 'companion'};
  const job = createJob({accountId: account.accountId, kind: 'codex', userText: '本轮文字', fromUserId: 'peer',
    contextToken: 'offline', session: {...session}, tempFiles: [], options: {
      cwd: root, mode: 'plan', profile: 'companion', prompt: '本轮文字',
      conversation: {accountId: account.accountId, peerId: 'peer'},
    }});
  session.activeJobId = job.id;
  const replyDecision: any = {at: Date.now(), elapsedMs: 10, model: 'gpt-5.6-luna', provider: 'openai',
    status: failed ? 'failed' : 'decided', ...(failed ? {error: '接话判断 API HTTP 429'} : {shouldReply: false, reason: 'side_chat'})};
  writeStatus(job.id, {state: failed ? 'failed' : 'completed', phase: 'done', updatedAt: Date.now(), session: {...session},
    result: {replyText: '', commands: [], fileChanges: [], threadId: session.threadId, generationSkipped: true, replyDecision,
      ...(failed ? {error: replyDecision.error} : {replyDisposition: 'no_reply', characterReview: {
        status: 'approved', checks: 0, elapsedMs: 0, issues: [], model: 'local-reply-decision', inputTokens: 0, outputTokens: 0,
        approvedReplyHash: createHash('sha256').update('').digest('hex'),
      }}),
    }});
  const sender: any = {inThread: (_: unknown, action: () => Promise<unknown>) => action(),
    sendText: async () => {throw Error('must not send');},
    startTyping: () => ({stop: async () => {}})};
  await watchJob(job.id, account, session, {save() {}} as any, sender, {workingDirectory: root});
  assert.equal(session.threadId, 'preserved-reply-thread'); assert.equal(session.rotateBeforeNext, false);
  assert.equal(session.activeJobId, undefined); assert.equal(session.state, 'idle');
  assert.equal(existsSync(join(root, 'runtime-notices', job.id + '.json')), false);
});
