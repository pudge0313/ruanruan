import { DatabaseSync } from 'node:sqlite';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../constants.js';

// Journal files are named by a hash of (accountId, peerId), so conversation
// identity is recovered from the latest inbound message's payload.chatContext.
// Group chats produce one file per member (journal key includes actorId);
// they are aggregated here by conversationId.

export interface ConversationSummary {
    conversationId: string;
    name: string;
    kind: 'private' | 'group';
    lastAt: number;
    files: string[];
}
export interface LogMessage {
    direction: 'in' | 'out';
    at: number;
    text: string;
    sender: string;
}

interface Identity {
    conversationId: string;
    name: string;
    kind: 'private' | 'group';
    lastAt: number;
    sender: string;
}

const CONVERSATIONS_DIR = join(DATA_DIR, 'conversations');
let cache: { data: ConversationSummary[]; mtimeMs: number } | undefined;

function openReadOnly(path: string): DatabaseSync | undefined {
    try {
        const db = new DatabaseSync(path, { readOnly: true });
        db.exec('PRAGMA busy_timeout=300');
        return db;
    } catch { return undefined; }
}

function scanFiles(): { file: string; identity: Identity }[] {
    let files: string[] = [];
    try { files = readdirSync(CONVERSATIONS_DIR).filter(name => name.endsWith('.sqlite3')); } catch { return []; }
    const result: { file: string; identity: Identity }[] = [];
    for (const file of files) {
        const db = openReadOnly(join(CONVERSATIONS_DIR, file));
        if (!db) continue;
        try {
            // Inbound payloads carry chatContext; outbound ones do not, so the
            // identity comes from the latest inbound row while lastAt reads
            // the newest row of any direction.
            const lastIn = db.prepare("SELECT at, payload FROM messages WHERE direction='in' ORDER BY seq DESC LIMIT 1").get() as { at: number; payload: string } | undefined;
            const lastAny = db.prepare('SELECT at FROM messages ORDER BY seq DESC LIMIT 1').get() as { at: number } | undefined;
            if (!lastIn || !lastAny) continue;
            const payload = JSON.parse(String(lastIn.payload)) as { chatContext?: { conversationId?: string; conversationName?: string; conversation_name?: string; kind?: string; actorId?: string; actorName?: string; actor_name?: string }; from_user_id?: string };
            const context = payload.chatContext;
            const conversationId = context?.conversationId ?? payload.from_user_id;
            if (!conversationId) continue;
            const kind = context?.kind === 'group' ? 'group' : 'private';
            const name = context?.conversationName || context?.actorName || context?.conversation_name || context?.actor_name || conversationId;
            result.push({ file, identity: { conversationId, name, kind, lastAt: Number(lastAny.at), sender: context?.actorName || context?.actor_name || name } });
        } catch { /* unreadable file: skip */ }
        finally { db.close(); }
    }
    return result;
}

export function listConversations(): ConversationSummary[] {
    let mtimeMs = 0;
    try { mtimeMs = statSync(CONVERSATIONS_DIR).mtimeMs; } catch { return []; }
    if (cache && cache.mtimeMs === mtimeMs) return cache.data;
    const byId = new Map<string, ConversationSummary>();
    for (const { file, identity } of scanFiles()) {
        const existing = byId.get(identity.conversationId);
        if (existing) {
            existing.files.push(file);
            if (identity.lastAt > existing.lastAt) existing.lastAt = identity.lastAt;
            if (identity.kind === 'private') { existing.name = identity.name; existing.kind = 'private'; }
        } else {
            byId.set(identity.conversationId, { conversationId: identity.conversationId, name: identity.name, kind: identity.kind, lastAt: identity.lastAt, files: [file] });
        }
    }
    const data = [...byId.values()].sort((a, b) => b.lastAt - a.lastAt);
    cache = { data, mtimeMs };
    return data;
}

export function messagesFor(conversationId: string, limit = 200): LogMessage[] {
    const summary = listConversations().find(item => item.conversationId === conversationId);
    if (!summary) return [];
    const merged: LogMessage[] = [];
    for (const file of summary.files) {
        const db = openReadOnly(join(CONVERSATIONS_DIR, file));
        if (!db) continue;
        try {
            const rows = db.prepare('SELECT direction, at, text, payload FROM messages ORDER BY seq DESC LIMIT ?').all(Math.max(limit, 50)) as { direction: string; at: number; text: string; payload: string }[];
            for (const row of rows) {
                let sender = '阮阮';
                if (row.direction === 'in') {
                    let actorName = summary.name;
                    try {
                        const payload = JSON.parse(String(row.payload)) as { chatContext?: { actorName?: string; actor_name?: string } };
                        actorName = payload.chatContext?.actorName || payload.chatContext?.actor_name || summary.name;
                    } catch { /* keep fallback */ }
                    sender = actorName;
                }
                merged.push({ direction: row.direction === 'in' ? 'in' : 'out', at: Number(row.at), text: String(row.text ?? ''), sender });
            }
        } catch { /* skip unreadable */ }
        finally { db.close(); }
    }
    return merged.sort((a, b) => b.at - a.at).slice(0, limit);
}
