import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {CodexRunOptions, CodexRunResult} from '../src/codex/bridge.js';
const root = mkdtempSync(join(tmpdir(), 'review-api-'));
process.env.WCB_DATA_DIR = root;
const {runReviewApi, runReviewModel} = await import('../src/review-api.js');
const {reviewCharacterReply, hasCharacterApproval} = await import('../src/character-review.js');
const {createMemoryStore} = await import('../src/memory.js');
mkdirSync(join(root, 'providers'));
writeFileSync(join(root, 'providers/llm.json'), JSON.stringify({active: 'codex', providers: {
  review: {baseUrl: 'https://review.example/v1', model: 'gpt-6-sol', reasoningEffort: 'low'},
}}));
writeFileSync(join(root, 'providers/review.json'), JSON.stringify({apiKey: 'offline-secret'}));
const picture = join(root, 'image.png');
writeFileSync(picture, Buffer.from('89504e470d0a1a0a', 'hex'));
test.after(() => rmSync(root, {recursive: true, force: true}));
const options:CodexRunOptions = {cwd: root, mode: 'plan', profile: 'consolidation', prompt: '待审 JSON 资料',
  baseInstructions: '仅事实核验', developerInstructions: 'JSON 核验协议',
  llmProvider: 'review', model: 'gpt-6-luna', reasoningEffort: 'none', serviceTier: 'fast',
  threadId: 'DO_NOT_SEND_THREAD', images: [picture]};
const pass = {verdict: 'pass', issues: [], conflicts: []};
const response = (value: unknown = pass, changes = {}) => new Response(JSON.stringify({status: 'completed',
  output: [{type: 'message', content: [{type: 'output_text', text: JSON.stringify(value)}]}],
  usage: {input_tokens: 800, input_tokens_details: {cached_tokens: 600}, output_tokens: 17,
    output_tokens_details: {reasoning_tokens: 0}}, ...changes}));

test('dedicated review preserves provider, none, priority, image and JSON corrections without a thread or tools', async () => {
  const corrections = {...pass, corrections: {social: null, state: [], crossDeliveries: [{id: 'existing', cancel: true}]}};
  let calls = 0;
  const result = await runReviewApi(options, root, (async (url: string, init: any) => {
    calls++;assert.equal(url, 'https://review.example/v1/responses');
    assert.equal(init.redirect, 'error');assert.equal(init.headers.Authorization, 'Bearer offline-secret');
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'gpt-6-luna');assert.equal(body.reasoning.effort, 'none');
    assert.equal(body.service_tier, 'priority');assert.equal(body.store, false);assert.equal(body.stream, false);
    assert.equal(body.instructions, '仅事实核验\n\nJSON 核验协议');
    assert.equal(body.input[0].content[0].text, options.prompt);
    assert.match(body.input[0].content[1].image_url, /^data:image\/png;base64,/);
    assert.equal(body.text.format.type, 'json_object');
    assert.equal(body.tools, undefined);assert.equal(body.previous_response_id, undefined);
    assert.doesNotMatch(init.body, /DO_NOT_SEND_THREAD|offline-secret/);
    return response(corrections);
  }) as any);
  assert.equal(calls, 1);assert.equal(result.error, undefined);assert.equal(result.threadId, undefined);
  assert.deepEqual(JSON.parse(result.replyText), corrections);
  assert.equal(result.inputTokens, 800);assert.equal(result.cachedInputTokens, 600);
  assert.equal(result.reasoningOutputTokens, 0);assert.equal(result.timing?.transport, 'api');
});

test('HTTP errors, incomplete output, malformed JSON and attempted tool calls fail closed with accounted usage', async () => {
  for (const make of [
    () => new Response('offline-secret upstream-body', {status: 429}),
    () => response(pass, {status: 'incomplete'}),
    () => response(pass, {output: [{type: 'function_call', name: 'something'}]}),
    () => response(pass, {output: [{type: 'message', content: [{type: 'refusal', refusal: 'no'}]}]}),
    () => response(pass, {output: [{type: 'message', content: [{type: 'output_text', text: 'invalid'}]}]}),
  ]) {
    let calls = 0;
    const result = await runReviewApi(options, root, (async () => {calls++;return make();}) as any);
    assert.equal(calls, 1);assert.ok(result.error);assert.equal(result.replyText, '');
    assert.doesNotMatch(JSON.stringify(result), /offline-secret|upstream-body/);
    if (!result.error.includes('HTTP')) assert.equal(result.inputTokens, 800);
  }
});

test('cancellation and request deadline abort HTTP without retrying or returning a partial approval', async () => {
  let calls = 0;
  const controller = new AbortController();
  const request = (async (_url: string, init: any) => {
    calls++;
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Error('offline-secret')));
      setTimeout(() => controller.abort(), 5);
    });
  }) as any;
  let result = await runReviewApi({...options, signal: controller.signal}, root, request);
  assert.equal(result.error, '审稿已取消');assert.equal(calls, 1);
  result = await runReviewApi({...options, signal: controller.signal}, root, request);
  assert.equal(calls, 1);assert.equal(result.error, '审稿已取消');
  result = await runReviewApi({...options, timeoutMs: 1}, root, (async (_url: string, init: any) => {
    await new Promise(resolve => setTimeout(resolve, 5));
    init.signal.throwIfAborted(); return response();
  }) as any);
  assert.equal(result.error, '审稿 API timeout');
});

test('API-backed default review never falls back to Codex if configuration is missing', async () => {
  const result = await runReviewModel({...options, llmProvider: 'missing'});
  assert.equal(result.error, '审稿 API 配置不可用');assert.equal(result.generationProvider, 'api');
});

test('fact conflict uses direct API for both checks, existing runner only for repair and accounts all calls', async () => {
  const memory = createMemoryStore('api-cycle');
  const target = {model: 'gpt-6-luna', llmProvider: 'review', reasoningEffort: 'none' as const, serviceTier: 'fast' as const};
  const opts:CodexRunOptions = {...options, images: undefined, profile: 'companion', prompt: '你几岁？',
    personaContext: {version: 'v2', fingerprint: 'offline', files: [], bytes: 0},
    characterFacts: '阮阮21岁。', reviewTarget: target, repairTarget: target};
  const draft:CodexRunResult = {replyText: '我31岁。', commands: [], fileChanges: []};
  let reviews = 0, repairs = 0;
  const result = await reviewCharacterReply(opts, draft, memory, async call => {
    repairs++; assert.equal(call.model, target.model);assert.equal(call.reasoningEffort, 'none');
    return {...draft, replyText: '我21岁。\n<<<RUANRUAN_STATE>>>{}', inputTokens: 20, outputTokens: 10};
  }, call => runReviewApi(call, root, (async () => {
    reviews++;
    return response(reviews === 1 ? {verdict: 'revise', issues: ['年龄矛盾'],
      conflicts: [{quote: '31岁', source: '/background', fact: '21岁'}]} : pass);
  }) as any));
  assert.equal(reviews, 2);assert.equal(repairs, 1);assert.equal(result.replyText, '我21岁。');
  assert.ok(hasCharacterApproval(result));assert.equal(result.characterReview?.transport, 'api');
  assert.equal(result.characterReview?.inputTokens, 1620);
  assert.deepEqual(result.characterReview?.usageCalls?.map(call => call.stage), ['review', 'revision', 'review']);
});
