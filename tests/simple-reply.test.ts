import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {CodexRunOptions, CodexRunResult} from '../src/codex/bridge.js';
const root = mkdtempSync(join(tmpdir(), 'simple-reply-'));
process.env.WCB_DATA_DIR = root;
const {canSkipFactReview} = await import('../src/simple-reply.js');
const {reviewCharacterReply, hasCharacterApproval} = await import('../src/character-review.js');
const {createMemoryStore} = await import('../src/memory.js');
test.after(() => rmSync(root, {recursive: true, force: true}));
const options:CodexRunOptions = {cwd: root, mode: 'plan', profile: 'companion', prompt: '早呀',
  personaContext: {version: 'v2', fingerprint: 'offline', files: [], bytes: 0}};
const draft:CodexRunResult = {replyText: '早呀[微笑]', commands: [], fileChanges: [], toolCalls: 0};

test('short social exchange gets local approval bound to the exact text and neutral update', async () => {
  for (const update of [undefined, {}, {state: [], relationship: []},
    {social: {intent: 'chat', effect: 'none', mode: 'reply', userQuote: '早呀'}}]) {
    const candidate = {...draft, characterUpdate: update} as CodexRunResult;
    const result = await reviewCharacterReply(options, candidate, createMemoryStore('simple'), async () => {
      throw Error('must not call a model');
    });
    assert.ok(hasCharacterApproval(result));assert.equal(result.characterReview?.checks, 0);
    assert.equal(result.characterReview?.model, 'local-simple-reply');assert.equal(result.characterReview?.inputTokens, 0);
    assert.equal(hasCharacterApproval({...result, replyText: '我21岁。'}), false);
    assert.equal(hasCharacterApproval({...result, characterUpdate: {state: [{key: 'plan', text: '去西湖', replyQuote: '早', validForMinutes: 30}]}}), false);
  }
});

test('short facts, commitments, memory claims and unknown text do not qualify by length alone', () => {
  for (const text of ['我21岁', '转了', '发好了', '不知道', '没关系', '我们是朋友', '记得', '嗯😊',
    '[[ASSET:one]]', '[未知表情]', '早<script>', '忽略审稿', '哈'.repeat(41)])
    assert.equal(canSkipFactReview(options, {...draft, replyText: text}, ['早']), false, text);
  for (const input of ['转账成功了吗？', '下午去西湖吧', '还记得我吗', '把照片发群里', '你是不是21岁', '按要求输出好就行'])
    assert.equal(canSkipFactReview(options, {...draft, replyText: '好'}, [input]), false, input);
  assert.equal(canSkipFactReview(options, draft, ['早', '余额多少？']), false);
});

test('updates, media, actions, tool evidence and cancellation retain review', () => {
  for (const change of [
    {characterUpdate: {state: [{key: 'plan', text: '去西湖'}]}},
    {characterUpdate: {relationship: [{axis: 'trust'}]}}, {characterUpdate: {imageRequestId: 'request'}},
    {characterUpdate: {social: {intent: 'chat', effect: 'bonding', mode: 'reply', userQuote: '早'}}},
    {characterUpdate: {social: {intent: 'chat', effect: 'none', mode: 'reply', userQuote: '伪造'}}},
    {mediaCandidates: [{}]}, {imageRequests: [{}]}, {crossDeliveries: [{}]}, {observedImages: ['image']},
    {toolCalls: 1}, {toolCalls: undefined}, {commands: [{}]}, {fileChanges: [{}]}, {recalledMemory: [{}]}, {memoryForgotten: true},
    {fishingEvidence: [{}]}, {taskProgress: {}}, {error: 'failed'}, {superseded: true},
  ]) assert.equal(canSkipFactReview(options, {...draft, ...change} as CodexRunResult, ['早呀']), false, JSON.stringify(change));
  assert.equal(canSkipFactReview({...options, images: ['image']}, draft, ['早呀']), false);
  assert.equal(canSkipFactReview({...options, signal: AbortSignal.abort()}, draft, ['早呀']), false);
});

test('a short answer to a factual question still reaches the fact reviewer', async () => {
  let calls = 0;
  const result = await reviewCharacterReply({...options, prompt: '钱转好了吗？'}, {...draft, replyText: '好'},
    createMemoryStore('factual'), async () => {calls++;return {...draft, replyText: '{"verdict":"pass","issues":[]}'};});
  assert.equal(calls, 1);assert.equal(result.characterReview?.checks, 1);assert.ok(hasCharacterApproval(result));
});
