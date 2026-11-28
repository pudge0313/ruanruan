import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../constants.js';
import type { ChatContext } from '../wechat/channel.js';

export interface ReplyPolicyContact {
    name: string;
    kind: 'private' | 'group';
    mode: 'allow' | 'pause';
    updatedAt: number;
    blockedCount: number;
}
export interface ReplyPolicy {
    globalPaused: boolean;
    contacts: Record<string, ReplyPolicyContact>;
}

const POLICY_PATH = join(DATA_DIR, 'reply-policy.json');
// Pause counters accumulate in memory and are flushed at most once a minute;
// a restart losing a few blocked counts only affects the admin display.
const BLOCK_FLUSH_MS = 60000;
let cache: { policy: ReplyPolicy; mtimeMs: number } | undefined;
let lastFlush = 0;

export function loadReplyPolicy(): ReplyPolicy {
    let mtimeMs = 0;
    try { mtimeMs = statSync(POLICY_PATH).mtimeMs; } catch { return cache?.policy ?? { globalPaused: false, contacts: {} }; }
    if (cache && cache.mtimeMs === mtimeMs) return cache.policy;
    try {
        const raw = JSON.parse(readFileSync(POLICY_PATH, 'utf8')) as Partial<ReplyPolicy>;
        const policy: ReplyPolicy = { globalPaused: raw.globalPaused === true, contacts: raw.contacts && typeof raw.contacts === 'object' ? raw.contacts : {} };
        cache = { policy, mtimeMs };
        return policy;
    } catch { return cache?.policy ?? { globalPaused: false, contacts: {} }; }
}
export function saveReplyPolicy(policy: ReplyPolicy): void {
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const temp = `${POLICY_PATH}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(policy, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, POLICY_PATH);
    try { cache = { policy, mtimeMs: statSync(POLICY_PATH).mtimeMs }; } catch { cache = undefined; }
    lastFlush = Date.now();
}
function touchContact(policy: ReplyPolicy, context: ChatContext): void {
    const name = context.conversationName || context.actorName || context.conversationId;
    const existing = policy.contacts[context.conversationId];
    if (existing) {
        if (existing.name !== name) { existing.name = name; existing.updatedAt = Date.now(); saveReplyPolicy(policy); }
        return;
    }
    policy.contacts[context.conversationId] = { name, kind: context.kind, mode: 'allow', updatedAt: Date.now(), blockedCount: 0 };
    saveReplyPolicy(policy);
}
function bumpBlocked(policy: ReplyPolicy, conversationId: string): void {
    const contact = policy.contacts[conversationId];
    if (!contact) return;
    contact.blockedCount += 1;
    contact.updatedAt = Date.now();
    if (Date.now() - lastFlush >= BLOCK_FLUSH_MS) saveReplyPolicy(policy);
}
// Entry gate for the WeChat monitor. Owner sessions stay always allowed and are
// not listed; every other contact is auto-registered as allowed on first sight.
export function replyPolicyGate(context: ChatContext, ownerSelf: boolean): { blocked: boolean; conversationId: string } | undefined {
    if (ownerSelf) return undefined;
    const policy = loadReplyPolicy();
    touchContact(policy, context);
    const blocked = policy.globalPaused || policy.contacts[context.conversationId]?.mode === 'pause';
    if (blocked) bumpBlocked(policy, context.conversationId);
    return { blocked, conversationId: context.conversationId };
}
