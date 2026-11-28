import { readFileSync, renameSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../constants.js';

// Per-relationship style memory. A daily job distills the recent conversation
// with each contact into a short profile; conversation assembly injects it as
// characterFacts so RuanRuan naturally talks differently with different people.
// The file is written only by the evolution jobs; conversation reads are cached.

export interface PersonStyle {
    nickname: string;
    memes: string[];
    topics: string[];
    counterpartStyle: string;
    ourStyle: string;
    rapport: string;
}
export interface PersonStyleEntry {
    name: string;
    kind: 'private' | 'group';
    updatedAt: number;
    turns: number;
    summary: PersonStyle | undefined;
}
interface StyleStore {
    profiles: Record<string, PersonStyleEntry>;
}

const STYLE_PATH = join(DATA_DIR, 'person-style.json');
const HINT_LIMIT = 420;
let cache: { store: StyleStore; mtimeMs: number } | undefined;

export function readStyleStore(): StyleStore {
    let mtimeMs = 0;
    try { mtimeMs = statSync(STYLE_PATH).mtimeMs; } catch { return { profiles: {} }; }
    if (cache && cache.mtimeMs === mtimeMs) return cache.store;
    try {
        const raw = JSON.parse(readFileSync(STYLE_PATH, 'utf8')) as Partial<StyleStore>;
        const store: StyleStore = { profiles: raw.profiles && typeof raw.profiles === 'object' ? raw.profiles : {} };
        cache = { store, mtimeMs };
        return store;
    } catch { return { profiles: {} }; }
}
export function saveStyleStore(store: StyleStore): void {
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const temp = `${STYLE_PATH}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, STYLE_PATH);
    try { cache = { store, mtimeMs: statSync(STYLE_PATH).mtimeMs }; } catch { cache = undefined; }
}
export function writePersonStyle(conversationId: string, entry: PersonStyleEntry): void {
    const store = readStyleStore();
    store.profiles[conversationId] = entry;
    saveStyleStore(store);
}
export function listPersonStyles(): Array<{ conversationId: string } & PersonStyleEntry> {
    const store = readStyleStore();
    return Object.entries(store.profiles).map(([conversationId, entry]) => ({ conversationId, ...entry }));
}

// Short hint text for one relationship, formatted for the characterFacts block.
export function personStyleHint(conversationId: string): string {
    const entry = readStyleStore().profiles[conversationId];
    const summary = entry?.summary;
    if (!summary) return '';
    const lines = [
        `【你和这位聊伴的相处风格（来自平时聊天，供自然延续）】`,
        summary.nickname ? `称呼：${summary.nickname}。` : '',
        summary.ourStyle ? `你在这个关系里的说话方式：${summary.ourStyle}` : '',
        summary.counterpartStyle ? `对方风格：${summary.counterpartStyle}` : '',
        summary.topics?.length ? `常聊：${summary.topics.join('、')}。` : '',
        summary.memes?.length ? `专属梗/常提起：${summary.memes.join('；')}。` : '',
        summary.rapport ? `关系：${summary.rapport}` : '',
    ].filter(Boolean);
    const text = lines.join('\n');
    return text.length > HINT_LIMIT ? text.slice(0, HINT_LIMIT) : text;
}
