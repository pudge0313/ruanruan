import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
const root = mkdtempSync(join(tmpdir(), 'memory-lifecycle-'));
process.env.WCB_DATA_DIR = root;
delete process.env.WCB_EMBEDDINGS_CONFIG;
const { createMemoryEventStore, eventDocument } = await import('../src/memory-events.js');
const { createSemanticMemory } = await import('../src/semantic-memory.js');
const { createMemoryStore, runWithMemory } = await import('../src/memory.js');
const { createConversationStore } = await import('../src/conversation.js');
const { consolidationOptions, commitConsolidation, pendingConsolidation, failConsolidation } = await import('../src/consolidation.js');
const { consolidationRetries } = await import('../src/consolidation-retry.js');
const { createMemoryFactStore } = await import('../src/memory-fact-store.js');
const { memoryStrength } = await import('../src/memory-retention.js');
const { selectMemoryWindow } = await import('../src/memory-window.js');
const { parseCodexOutput } = await import('../src/codex/events.js');
import type { EventInput } from '../src/memory-events.js';
import type { MemoryScope } from '../src/memory-fact-store.js';
import type { Session } from '../src/session.js';
const privateScope: MemoryScope = { kind: 'private', id: 'person-a' };
const groupScope: MemoryScope = { kind: 'group', id: 'room-a' };
const t = Date.parse('2026-11-17T10:00:00+08:00');
const input = (id: string, extra: Partial<EventInput> = {}): EventInput => ({ action: 'create', title: '西湖散步',
  detail: '周五下午去西湖散步', state: 'planned', participants: ['person-a'],
  scheduledAt: '2026-11-20T14:00:00+08:00', source: { messageId: id, at: new Date(t).toISOString(), quote: '周五去西湖', speakerId: 'person-a' },
  reinforce: true, ...extra });
const nextSource = (id: string, quote: string) => ({ messageId: id, at: new Date(t + 2 * 86400000).toISOString(), quote, speakerId: 'person-a' });
const config = { apiKey: 'offline-only', baseUrl: 'https://fixture.invalid/v1', model: 'offline-vector', dimensions: 3, queryTimeoutMs: 200 };
test.after(() => rmSync(root, { recursive: true, force: true }));

test('decay is separate from importance, reinforcement and validity', () => {
  const now = t + 90 * 86400000;
  const casual = { at: t, importance: 0.2 }, important = { at: t, importance: 0.95 };
  assert.ok(memoryStrength(important, now) > memoryStrength(casual, now));
  assert.ok(memoryStrength({ ...casual, reinforcementCount: 5 }, now) > memoryStrength(casual, now));
  assert.equal(memoryStrength({ ...casual, protected: true }, now), 1);
  assert.equal(memoryStrength({ at: t }, now), 1, 'legacy metadata is not silently guessed');
  assert.equal(memoryStrength(casual, t - 1), 1, 'future clock skew cannot exceed full strength');
});

test('cross-day rescheduling keeps one event, participants, time and causal history', () => {
  const store = createMemoryEventStore(join(root, 'reschedule'));
  const original = store.apply(privateScope, input('invite'));
  const shortlist = store.candidates(privateScope, '明天的事改周六吧');
  assert.equal(shortlist[0].id, original.id, 'pending events do not require the old place keyword');
  const changed = store.apply(privateScope, input('unused', { action: 'change', eventId: original.id, expectedRevision: original.revision,
    title: undefined, detail: '改为周六下午去西湖，周五要加班', scheduledAt: '2026-11-21T14:00:00+08:00', cause: '周五要加班', source: nextSource('reschedule', '明天的事改周六吧，周五要加班') }));
  assert.equal(changed.id, original.id); assert.equal(changed.revision, 2);
  assert.deepEqual(changed.participants, ['person-a']); assert.equal(changed.cause, '周五要加班');
  assert.equal(store.candidates(privateScope, '').length, 1);
  assert.equal(store.history(original.id, privateScope)[1].scheduledAt, original.scheduledAt);
});

for (const action of ['cancel', 'complete', 'correction'] as const) test(`${action} changes the current event without deleting its history`, () => {
  const store = createMemoryEventStore(join(root, action)), before = store.apply(privateScope, input(action));
  const event = store.apply(privateScope, input('ignored', { action, eventId: before.id, expectedRevision: before.revision,
    source: nextSource(`${action}-next`, '这事变了'), state: 'uncertain', cause: '新的明确说明' }));
  assert.equal(event.state, action === 'cancel' ? 'cancelled' : action === 'complete' ? 'completed' : 'uncertain');
  assert.equal(event.change, action); assert.equal(store.history(event.id, privateScope).length, 2);
});

test('two similar independent plans stay distinct', () => {
  const store = createMemoryEventStore(join(root, 'similar'));
  const first = store.apply(privateScope, input('first'));
  const second = store.apply(privateScope, input('second', { detail: '下周再去一次', scheduledAt: '2026-11-27T14:00:00+08:00' }));
  assert.notEqual(first.id, second.id); assert.equal(store.candidates(privateScope, '西湖').length, 2);
});

test('idempotent source replay and self repetition do not reinforce an event', () => {
  const store = createMemoryEventStore(join(root, 'replay')), original = store.apply(privateScope, input('a'));
  assert.deepEqual(store.apply(privateScope, input('a')), original);
  const own = store.apply(privateScope, input('own', { action: 'reinforce', eventId: original.id, expectedRevision: original.revision,
    source: nextSource('own', '又想起来了'), reinforce: false }));
  assert.equal(own.reinforcementCount, original.reinforcementCount);
  const actual = store.apply(privateScope, input('new', { action: 'reinforce', eventId: own.id, expectedRevision: own.revision,
    source: { ...nextSource('new', '就按这个约定'), at: new Date(t + 3 * 86400000).toISOString() } }));
  assert.equal(actual.reinforcementCount, original.reinforcementCount + 1);
});

test('stale versions, cross-scope references and another actor cannot overwrite a plan', () => {
  const store = createMemoryEventStore(join(root, 'conflicts')), event = store.apply(privateScope, input('a'));
  const change = input('unused', { action: 'change', eventId: event.id, expectedRevision: 2, source: nextSource('b', '改期') });
  assert.throws(() => store.apply(privateScope, change), /revision/);
  assert.throws(() => store.apply(groupScope, { ...change, expectedRevision: 1 }), /revision/);
  assert.throws(() => store.apply(privateScope, { ...change, expectedRevision: 1, participants: ['stranger'] }), /participant/);
  assert.deepEqual(store.candidates(groupScope, '西湖'), []);
});

test('summary claims reference original events and expire immediately on source correction', () => {
  const store = createMemoryEventStore(join(root, 'summaries'));
  const events = ['one', 'two', 'three'].map(id => store.apply(privateScope, input(id)));
  const batch = store.summaryBatch(privateScope)!;
  assert.ok(batch); store.saveSummaries(privateScope, batch, [{ text: '这几次聊起西湖，都是下午散步的打算', eventIds: events.slice(0, 2).map(e => e.id) }]);
  assert.equal(store.summaries(privateScope).length, 1);
  assert.equal(store.summaryBatch(privateScope), undefined, 'unchanged source set does not generate another summary');
  const changed = store.apply(privateScope, input('other', { action: 'cancel', eventId: events[0].id, expectedRevision: 1, source: nextSource('cancel', '不去了') }));
  assert.equal(changed.state, 'cancelled'); assert.equal(store.summaries(privateScope).length, 0);
  assert.throws(() => store.saveSummaries(privateScope, batch, [{ text: '过期结论', eventIds: events.slice(0, 2).map(e => e.id) }]), /changed/);
});

test('summaries cannot cite another summary or a private event from a group', () => {
  const store = createMemoryEventStore(join(root, 'summary-scope'));
  const events = ['1', '2', '3'].map(id => store.apply(privateScope, input(id)));
  const batch = store.summaryBatch(privateScope)!;
  assert.throws(() => store.saveSummaries(privateScope, batch, [{ text: '摘要的摘要', eventIds: [events[0].id, 'sum_fake'] }]), /changed/);
  assert.throws(() => store.saveSummaries(groupScope, batch, [{ text: '泄漏', eventIds: events.slice(0, 2).map(e => e.id) }]), /changed/);
});

test('forgetting invalidates events, summaries and delayed reimports by source', () => {
  const store = createMemoryEventStore(join(root, 'forget'));
  const events = ['1', '2', '3'].map(id => store.apply(privateScope, input(id)));
  store.saveSummaries(privateScope, store.summaryBatch(privateScope)!, [{ text: '一起聊起散步', eventIds: events.slice(0, 2).map(e => e.id) }]);
  assert.equal(store.forgetSources(privateScope, ['1']), 1);
  assert.equal(store.get(events[0].id, privateScope), undefined); assert.equal(store.summaries(privateScope).length, 0);
  assert.deepEqual(store.history(events[0].id, privateScope), []);
  assert.throws(() => store.apply(privateScope, input('1')), /Forgotten/);
});

test('search is read-only while an index writer holds its transaction', async () => {
  const index = createSemanticMemory(join(root, 'read-only'), 'scope');
  index.sync([{ id: 'note', kind: 'fact', text: '喜欢玉米', sourceIds: [], at: t, provenance: 'fixture' }]);
  const before = readFileSync(index.path), writer = new DatabaseSync(index.path);
  writer.exec('BEGIN IMMEDIATE');
  try {
    const started = performance.now(), result = await index.search('玉米');
    assert.equal(result.hits.length, 1); assert.ok(performance.now() - started < 300);
    assert.deepEqual(readFileSync(index.path), before);
  } finally { writer.exec('ROLLBACK'); writer.close(); }
});

test('querying an absent vector store does not create it or start embedding', async () => {
  const index = createSemanticMemory(join(root, 'empty'), 'none');
  assert.equal((await index.search('记得那家店么', { config })).hits.length, 0);
  assert.equal(existsSync(index.path), false); assert.equal(index.stats().documents, 0);
});

for (const code of [401, 429, 503]) test(`embedding HTTP ${code} falls back locally with a distinct reason`, async t => {
  const index = createSemanticMemory(join(root, `http-${code}`), 'a');
  index.sync([{ id: 'local', kind: 'fact', text: '以前喜欢绿茶', at: Date.now(), sourceIds: [], provenance: 'fixture' }]);
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
  await index.index(config);
  globalThis.fetch = async () => new Response('', { status: code });
  const result = await index.search('绿茶', { config });
  assert.equal(result.status, 'lexical_fallback'); assert.equal(result.fallbackReason, `http_${code}`);
  assert.equal(result.hits[0].id, 'local'); assert.ok(result.timing.embeddingMs >= 0);
});

test('expired sources disappear from reads before idle physical deletion', async () => {
  const index = createSemanticMemory(join(root, 'expiration'), 'a');
  index.sync([{ id: 'soon', kind: 'fact', text: '临时在南京', at: Date.now(), sourceIds: [], provenance: 'fixture', expiresAt: new Date(Date.now() + 20).toISOString() }]);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual((await index.search('南京')).hits, []);
  assert.equal(index.stats().documents, 1, 'the read did not clean up the index');
  index.maintenance(); assert.equal(index.stats().documents, 0);
});

test('unchanged memory leases expire and compaction or revision changes reintroduce it', () => {
  const material = { facts: [{ id: 'a', revision: 1, value: '茶' }], events: [{ id: 'b', revision: 1, state: 'planned' }] };
  const first = selectMemoryWindow(material, undefined, 'thread', 0, 1);
  const previous = { threadId: 'thread', epoch: 0, entries: first.entries };
  assert.equal(selectMemoryWindow(material, previous, 'thread', 0, 2).selected.facts!.length, 0);
  assert.equal(selectMemoryWindow(material, previous, 'thread', 0, 2).selected.events!.length, 1, 'pending promises always remain visible');
  for (const [thread, epoch, turn] of [['thread', 1, 2], ['new', 0, 2], ['thread', 0, 7]] as const)
    assert.equal(selectMemoryWindow(material, previous, thread, epoch, turn).selected.facts!.length, 1);
  assert.equal(selectMemoryWindow({ facts: [{ id: 'a', revision: 2 }] }, previous, 'thread', 0, 2).selected.facts!.length, 1);
  assert.equal(selectMemoryWindow(material, previous, 'thread', 0, 2, true).selected.facts!.length, 1);
});

test('only confirmed native compaction events count, even when notifications repeat', () => {
  const started = { type: 'item.started', item: { id: 'compact', type: 'context_compaction' } };
  const completed = { ...started, type: 'item.completed' };
  assert.equal(parseCodexOutput(JSON.stringify(started), '', 0).compactions, undefined);
  assert.equal(parseCodexOutput([started, completed, completed].map(row => JSON.stringify(row)).join('\n'), '', 0).compactions, 1);
});

test('facts distinguish a real move from an earlier mistaken statement', () => {
  const store = createMemoryFactStore(join(root, 'fact-change'));
  const base = { scope: privateScope, subjectId: 'a', attribute: '常住地', value: '上海', source: { messageId: 'a', at: new Date(t).toISOString(), quote: '我住上海' } };
  const initial = store.upsert(base); assert.notEqual(initial.action, 'suppressed');
  const move = store.upsert({ ...base, value: '南京', supersedes: initial.fact!.id, expectedRevision: initial.fact!.revision, changeKind: 'update', source: nextSource('b', '搬到南京') });
  assert.equal(store.get(initial.fact!.id, { scope: privateScope })!.status, 'superseded');
  const correction = store.upsert({ ...base, value: '杭州', supersedes: move.fact!.id, expectedRevision: move.fact!.revision, changeKind: 'correction', source: { ...nextSource('c', '说错了，是杭州'), at: new Date(t + 3 * 86400000).toISOString() } });
  assert.equal(store.get(move.fact!.id, { scope: privateScope })!.status, 'retracted');
  assert.equal(store.search({ scope: privateScope, at: new Date(t + 2.5 * 86400000).toISOString() }).length, 0, 'a retracted claim is not past truth');
  assert.equal(store.search({ scope: privateScope, includeHistory: true }).length, 3);
  assert.equal(correction.fact!.changeKind, 'correction');
});

test('changing a future plan immediately retires the previous plan, before either scheduled date', () => {
  const store = createMemoryFactStore(join(root, 'fact-plan'));
  const first = store.upsert({ scope: privateScope, subjectId: 'a', attribute: '出游', value: '周五', assertion: 'plan',
    source: { messageId: 'a', at: new Date(t).toISOString(), quote: '周五去' }, validFrom: '2026-11-20T06:00:00Z', recordedAt: new Date(t).toISOString() }).fact!;
  const second = store.upsert({ scope: privateScope, subjectId: 'a', attribute: '出游', value: '周六', assertion: 'plan', supersedes: first.id,
    source: nextSource('b', '改周六'), validFrom: '2026-11-21T06:00:00Z', recordedAt: new Date(t + 2 * 86400000).toISOString() }).fact!;
  assert.deepEqual(store.search({ scope: privateScope, at: new Date(t + 2.2 * 86400000).toISOString() }).map(row => row.id), [second.id]);
  assert.deepEqual(store.search({ scope: privateScope, at: new Date(t + 86400000).toISOString() }).map(row => row.id), [first.id]);
});

test('repeated evidence from one message cannot inflate a fact strength count', () => {
  const store = createMemoryFactStore(join(root, 'fact-reinforcement'));
  const base = { scope: privateScope, subjectId: 'a', attribute: '饮品', value: '茶', source: { messageId: 'a', at: new Date(t).toISOString(), quote: '喜欢茶' } };
  store.upsert(base); store.upsert(base); store.upsert({ ...base, source: { ...base.source, quote: '我喜欢茶' } });
  assert.equal(store.search({ scope: privateScope })[0].evidenceCount, 1);
});

test('a repair queue retains failed extraction items but caps retries and excludes forbidden evidence', () => {
  const memory = createMemoryStore('retry', root), queue = consolidationRetries(memory.dir, 'owner');
  const item = { messageId: 'a', fact: { attribute: '家' }, evidence: '在南京' };
  queue.reject('upsert', item, 'Invalid date', true);
  const first = queue.pending(); assert.equal(first.length, 1);
  queue.reject('upsert', item, 'Invalid date', true);
  queue.reject('upsert', item, 'Invalid date', true);
  assert.equal(queue.pending().length, 0);
  queue.reject('upsert', { ...item, messageId: 'forgotten' }, 'Forgotten', false);
  assert.equal(queue.pending().length, 0);
  const good = queue.reject('upsert', { ...item, messageId: 'repair' }, 'Invalid date', true);
  queue.finish([good]); assert.equal(queue.pending().length, 0);
});

test('offline consolidation supplies old event IDs and commits only revisions tied to delivered sources', () => {
  const account = 'consolidate-event', peer = 'owner', memory = createMemoryStore(account, root), journal = createConversationStore(account, peer, root);
  const messageId = journal.record('in', { message_id: 'a', item_list: [{ type: 1, text_item: { text: '周五去西湖' } }] }, t, undefined, 'companion');
  let batch = pendingConsolidation(account, peer, 0, Date.now(), { directory: root })!;
  consolidationOptions(batch, account, { cwd: root });
  commitConsolidation(account, batch, { commands: [], fileChanges: [], replyText: JSON.stringify({ upsert: [], state: [], events: [{ action: 'create', messageId, evidence: '周五去西湖', title: '西湖', detail: '周五去西湖', state: 'planned' }] }) });
  const before = memory.events.candidates(memory.factContext.scope, '')[0];
  const changedId = journal.record('in', { message_id: 'b', item_list: [{ type: 1, text_item: { text: '明天的事改周六吧' } }] }, t + 2 * 86400000, undefined, 'companion');
  batch = pendingConsolidation(account, peer, 0, Date.now(), { directory: root })!;
  const prompt = consolidationOptions(batch, account, { cwd: root }).prompt;
  assert.ok(prompt.includes(before.id));
  const result = commitConsolidation(account, batch, { commands: [], fileChanges: [], replyText: JSON.stringify({ upsert: [], state: [], events: [{ action: 'change', eventId: before.id, expectedRevision: before.revision,
    messageId: changedId, evidence: '明天的事改周六吧', title: '西湖', detail: '改成周六去西湖', state: 'planned' }] }) });
  assert.equal(result.rejected.length, 0); assert.equal(memory.events.candidates(memory.factContext.scope, '').length, 1);
  assert.match(memory.events.get(before.id, memory.factContext.scope)!.detail, /周六/);
});

test('automatic lookup never imports a private event into a group prompt', async () => {
  const person = { platform: 'wechat' as const, accountId: 'bot', actorId: 'a', audience: 'private' };
  const privateMemory = createMemoryStore('private-event', root, person);
  privateMemory.events.apply(privateMemory.factContext.scope, input('secret', { title: '私密安排', detail: '私聊约定去医院' }));
  const memory = createMemoryStore('group-event', root, { ...person, audience: 'room@chatroom' });
  const session: Session = { state: 'idle', workingDirectory: root };
  await runWithMemory({ cwd: root, mode: 'plan', profile: 'companion', prompt: '你知道他约的什么事吗',
    conversation: { accountId: 'group-event', peerId: 'room@chatroom', roomId: 'room@chatroom', messageIds: [], person: { ...person, audience: 'room@chatroom' } } }, session, memory, () => {}, async call => {
    assert.doesNotMatch(call.prompt, /医院|私密安排/); assert.doesNotMatch(JSON.stringify(call.turnFacts), /医院|私密安排/);
    return { replyText: '什么事呀', threadId: 'offline', commands: [], fileChanges: [] };
  });
});

for (const failure of ['timeout', 'cancelled', 'invalid_response'] as const) test(`embedding ${failure} is distinct from provider HTTP errors`, async t => {
  const index = createSemanticMemory(join(root, failure), 'a');
  index.sync([{ id: 'local', kind: 'fact', text: '喜欢喝红茶', at: Date.now(), sourceIds: [], provenance: 'fixture' }]);
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
  await index.index(config);
  const controller = new AbortController();
  globalThis.fetch = async (_url, options) => {
    if (failure === 'invalid_response') return new Response('{"data":[]}');
    if (failure === 'cancelled') controller.abort();
    await new Promise((_, reject) => {
      if (options?.signal?.aborted) reject(Error('stopped'));
      else options?.signal?.addEventListener('abort', () => reject(Error('stopped')), { once: true });
    });
    throw Error('unreachable');
  };
  // AbortSignal.timeout is unref'ed; keep this isolated fixture alive until it fires.
  const timer = setTimeout(() => {}, 1000); t.after(() => clearTimeout(timer));
  const result = await index.search('红茶', { config, signal: controller.signal });
  assert.equal(result.fallbackReason, failure); assert.equal(result.hits[0].id, 'local');
});

test('a delayed query vector cannot resurrect a fact forgotten while it was in flight', async t => {
  const directory = join(root, 'late'), account = 'late', peer = 'owner';
  const memory = createMemoryStore(account, directory), journal = createConversationStore(account, peer, directory);
  const id = journal.record('in', { message_id: 'tea', item_list: [{ type: 1, text_item: { text: '喜欢桂花红茶' } }] }, Date.now(), undefined, 'companion');
  memory.remember('tea', '喜欢桂花红茶', id);
  const index = memory.semantic(peer, 0, directory), original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const response = (n: number) => new Response(JSON.stringify({ data: Array.from({ length: n }, (_, index) => ({ index, embedding: [1, 0, 0] })) }));
  globalThis.fetch = async (_url, options) => response(JSON.parse(String(options?.body)).input.length);
  await index.index(config);
  globalThis.fetch = async () => { memory.forget('tea'); return response(1); };
  assert.deepEqual((await index.search('桂花红茶', { config })).hits, []);
  assert.deepEqual(memory.recall('桂花红茶'), []);
});

test('failed whole batches are retained for inspection and cannot retry indefinitely', () => {
  const account = 'batch-budget', journal = createConversationStore(account, 'owner', root);
  journal.record('in', { message_id: 'a', item_list: [{ type: 1, text_item: { text: '记一下周五的事' } }] }, Date.now(), undefined, 'companion');
  const batch = pendingConsolidation(account, 'owner', 0, Date.now(), { directory: root })!;
  assert.equal(failConsolidation(account, batch, 'invalid_json').exhausted, false);
  assert.equal(failConsolidation(account, batch, 'invalid_json').exhausted, false);
  assert.equal(failConsolidation(account, batch, 'invalid_json').exhausted, true);
  assert.equal(pendingConsolidation(account, 'owner', 0, Date.now(), { directory: root }), undefined);
});

test('ambiguous event references remain deferred rather than becoming two active plans', () => {
  const account = 'ambiguous', memory = createMemoryStore(account, root), journal = createConversationStore(account, 'owner', root);
  const id = journal.record('in', { message_id: 'a', item_list: [{ type: 1, text_item: { text: '那个改到周六吧' } }] }, Date.now(), undefined, 'companion');
  const batch = pendingConsolidation(account, 'owner', 0, Date.now(), { directory: root })!;
  const outcome = commitConsolidation(account, batch, { commands: [], fileChanges: [], replyText: JSON.stringify({ upsert: [], state: [], events: [{ action: 'defer', messageId: id, evidence: '那个改到周六吧' }] }) });
  assert.equal(outcome.saved, 0); assert.equal(memory.events.candidates(memory.factContext.scope, '').length, 0);
  assert.equal(consolidationRetries(memory.dir, 'owner').deferred().length, 1);
  assert.equal(consolidationRetries(memory.dir, 'owner').pending().length, 0, 'ambiguity does not repeatedly spend model quota');
});

test('a confirmed compaction refreshes both factual evidence and field definitions on the next turn', async () => {
  const memory = createMemoryStore('compaction-refresh', root), session: Session = { state: 'idle', workingDirectory: root };
  memory.remember('drink', '我喜欢喝红茶', 'drink');
  const options = { cwd: root, mode: 'plan' as const, profile: 'companion' as const, prompt: '红茶怎么样' };
  await runWithMemory(options, session, memory, () => {}, async () => ({ replyText: '挺好喝', threadId: 'native', commands: [], fileChanges: [], compactions: 1 }));
  assert.equal(session.contextEpoch, 1); assert.equal(session.memoryWindow, undefined);
  await runWithMemory(options, session, memory, () => {}, async call => {
    assert.match(call.prompt, /完整快照/); assert.match(call.prompt, /我喜欢喝红茶/);
    return { replyText: '嗯嗯', threadId: 'native', commands: [], fileChanges: [] };
  });
});

test('scope reset removes derived memories without touching another person or group', () => {
  const store = createMemoryEventStore(join(root, 'scope-reset'));
  store.apply(privateScope, input('private')); store.apply(groupScope, input('group'));
  const other: MemoryScope = { kind: 'private', id: 'other-person' };
  store.apply(other, input('other'));
  assert.equal(store.forgetScope(privateScope), 1);
  assert.equal(store.candidates(privateScope, '').length, 0);
  assert.equal(store.candidates(groupScope, '').length, 1); assert.equal(store.candidates(other, '').length, 1);
});
