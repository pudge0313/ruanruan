import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA_DIR } from '../constants.js';
import { listConversations, messagesFor } from '../desktop/reply-log.js';
import { writePersonStyle, type PersonStyle } from './style-profile.js';
import { providerCredentialsFactory } from './llm-access.js';

// Daily job: distill each relationship's recent conversation into a style
// profile using the active LLM provider (OpenAI-compatible chat completions).

const MIN_TURNS = 8;

function parseSummary(text: string): PersonStyle | undefined {
    const cleaned = text.replace(/^```(?:json)?/u, '').replace(/```$/u, '').trim();
    const start = cleaned.indexOf('{'), end = cleaned.lastIndexOf('}');
    if (start < 0 || end <= start) return undefined;
    try {
        const value = JSON.parse(cleaned.slice(start, end + 1)) as Partial<PersonStyle>;
        if (!value.ourStyle) return undefined;
        return {
            nickname: String(value.nickname ?? '').slice(0, 40),
            memes: (value.memes ?? []).slice(0, 4).map(m => String(m).slice(0, 60)),
            topics: (value.topics ?? []).slice(0, 3).map(t => String(t).slice(0, 40)),
            counterpartStyle: String(value.counterpartStyle ?? '').slice(0, 120),
            ourStyle: String(value.ourStyle).slice(0, 160),
            rapport: String(value.rapport ?? '').slice(0, 80),
        };
    } catch { return undefined; }
}

const PROMPT_HEAD = '你是对话风格分析器。根据两人最近的微信聊天记录，提炼阮阮和这位聊伴之间的相处风格。只输出一个 JSON 对象（不要多余文字），格式：\n'
    + '{"nickname":"双方实际使用的称呼，没有就空串","memes":["两人专属梗或常提起的事，最多4条，没有就空数组"],"topics":["反复出现的话题，最多3条"],"counterpartStyle":"对方说话风格，一两句","ourStyle":"阮阮在这个关系里的说话方式，一两句，具体到语气和长短","rapport":"亲近程度一句话"}\n'
    + '只从实际对话提炼，不臆造。聊天记录（in=对方，out=阮阮）：\n';

export async function applyStyles(): Promise<{ updated: string[]; skipped: string[] }> {
    const llm = providerCredentialsFactory();
    const updated: string[] = [], skipped: string[] = [];
    for (const conversation of listConversations()) {
        try {
            const records = messagesFor(conversation.conversationId, 50);
            if (records.length < MIN_TURNS) { skipped.push(conversation.conversationId); continue; }
            const transcript = JSON.stringify(records.map(m => ({ d: m.direction, s: m.sender, t: m.text })));
            const summary = parseSummary(await llm.complete(PROMPT_HEAD + transcript));
            if (!summary) { skipped.push(conversation.conversationId); continue; }
            writePersonStyle(conversation.conversationId, {
                name: conversation.name, kind: conversation.kind, updatedAt: Date.now(), turns: records.length, summary,
            });
            updated.push(`${conversation.name}(${conversation.conversationId})`);
        } catch (error) {
            console.error(`style-apply ${conversation.name}:`, String(error));
            skipped.push(conversation.conversationId);
        }
    }
    return { updated, skipped };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    applyStyles().then(result => {
        console.log(JSON.stringify({ updated: result.updated, skipped: result.skipped }));
        process.exit(0);
    }).catch(error => { console.error(String(error)); process.exit(1); });
}
