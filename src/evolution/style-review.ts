import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA_DIR } from '../constants.js';
import { listConversations, messagesFor } from '../desktop/reply-log.js';
import { loadPersonaSnapshot } from '../persona.js';
import { providerCredentialsFactory, type LlmAccess } from './llm-access.js';

// Weekly job: self-review of RuanRuan's own real output. Statistics plus an
// LLM self-review produce (a) a report and (b) optionally an "evolution
// section" draft that a human confirms through the persona version flow.
// The core task rules (section 一 of the persona) are never touched: the
// draft is an insert-only section reviewed by a human before adoption.

export interface StyleStats {
    count: number;
    avgLength: number;
    particles: Record<string, number>;
    emoticons: Record<string, number>;
    openers: Record<string, number>;
}
export interface ReviewReport {
    at: number;
    stats: StyleStats;
    observations: string[];
    adoptable: string[];
    violations: string[];
    shouldDraft: boolean;
}
export interface StyleDraft {
    at: number;
    basedOn: string;
    target: string;
    section: string;
    report: ReviewReport;
}

const DRAFT_DIR = join(DATA_DIR, 'style-drafts');
const PARTICLE_RE = /(呗|呀|哈{2,}|呢|吧|哦|嘛|诶|嗯|噢|咯|唷)/gu;
const EMOTICON_RE = /\[[^\]]{1,6}\]/gu;

function collectStats(): { stats: StyleStats; samples: string[] } {
    const texts: string[] = [];
    for (const conversation of listConversations()) {
        for (const message of messagesFor(conversation.conversationId, 200)) {
            if (message.direction === 'out' && message.text) texts.push(message.text);
        }
    }
    const particles: Record<string, number> = {}, emoticons: Record<string, number> = {}, openers: Record<string, number> = {};
    let totalLength = 0;
    for (const text of texts) {
        totalLength += text.length;
        for (const match of text.matchAll(PARTICLE_RE)) particles[match[1]] = (particles[match[1]] ?? 0) + 1;
        for (const match of text.matchAll(EMOTICON_RE)) emoticons[match[0]] = (emoticons[match[0]] ?? 0) + 1;
        const opener = text.slice(0, 2);
        if (opener) openers[opener] = (openers[opener] ?? 0) + 1;
    }
    const top = (table: Record<string, number>, n = 8) => Object.fromEntries(Object.entries(table).sort((a, b) => b[1] - a[1]).slice(0, n));
    return {
        stats: { count: texts.length, avgLength: texts.length ? Math.round(totalLength / texts.length) : 0, particles: top(particles), emoticons: top(emoticons), openers: top(openers) },
        samples: texts.slice(-40),
    };
}

function coreRules(instructions: string): string {
    const start = instructions.indexOf('## 一、');
    const end = instructions.indexOf('## 二、');
    return start >= 0 && end > start ? instructions.slice(start, end) : instructions.slice(0, 1200);
}

export async function runStyleReview(): Promise<ReviewReport> {
    const { stats, samples } = collectStats();
    const persona = loadPersonaSnapshot(true);
    if (!persona) throw Error('Active persona unavailable');
    const llm = providerCredentialsFactory();
    const prompt = '你是人设风格评审。以下是虚拟角色阮阮最近真实输出的统计、原文样本，以及她的核心人设铁律。\n'
        + '任务：判断当前表达是否出现值得沉淀的稳定风格变化（新口头禅、语气倾向、句式习惯），以及是否有越界内容（违背铁律或人设核心自我认知）。\n'
        + '只输出一个 JSON 对象：{"observations":["客观观察，最多4条"],"adoptable":["可写入人设说话习惯的具体变化，最多3条，没有就空数组"],"violations":["越界内容，如有"],"shouldDraft":true或false}\n'
        + '判据：变化需在样本中反复出现（≥3次）才算稳定；一次性偶发不采纳。\n'
        + `统计：${JSON.stringify(stats)}\n最近输出样本（JSON）：${JSON.stringify(samples)}\n铁律：\n${coreRules(persona.instructions)}`;
    const raw = await llm.complete(prompt);
    const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
    if (start < 0) throw Error('review output not JSON');
    const report = JSON.parse(raw.slice(start, end + 1)) as Omit<ReviewReport, 'at' | 'stats'>;
    const full: ReviewReport = { at: Date.now(), stats, observations: report.observations ?? [], adoptable: report.adoptable ?? [], violations: report.violations ?? [], shouldDraft: report.shouldDraft === true && (report.adoptable ?? []).length > 0 };
    mkdirSync(join(DATA_DIR, 'style-review'), { recursive: true, mode: 0o700 });
    writeFileSync(join(DATA_DIR, 'style-review', 'latest.json'), JSON.stringify(full, null, 2) + '\n', { mode: 0o600 });
    if (full.shouldDraft) await writeDraft(full, persona.instructions, llm);
    return full;
}

async function writeDraft(report: ReviewReport, instructions: string, llm: LlmAccess): Promise<void> {
    const section = (await llm.complete('你是人设文档撰写者。把以下「可采纳的风格变化」写成一段可直接插入阮阮人设文档的《自进化沉淀》章节。\n'
        + '要求：第二人称「你」；只描述说话习惯与表达方式；300字以内；风格与现有文档一致（直接、具体、短句）；不涉及人物背景、关系数值或任何铁律内容；不要标题、不要解释，只输出章节正文。\n'
        + `可采纳变化：${JSON.stringify(report.adoptable)}\n现有文档语气参考（节选）：\n${instructions.slice(instructions.indexOf('## 四、'), instructions.indexOf('## 五、'))}`)).trim();
    if (!section || section.length < 40) return;
    const editions = readEditions();
    const target = `V${editions + 1}`;
    mkdirSync(join(DRAFT_DIR, 'latest-draft'), { recursive: true, mode: 0o700 });
    writeFileSync(join(DRAFT_DIR, 'latest-draft', 'evolution-section.md'), section + '\n', { mode: 0o600 });
    writeFileSync(join(DRAFT_DIR, 'latest-draft', 'draft.json'), JSON.stringify({ at: Date.now(), basedOn: `V${editions}`, target, section: 'insert-before-七', report } satisfies StyleDraft, null, 2) + '\n', { mode: 0o600 });
}

function readEditions(): number {
    const persona = loadPersonaSnapshot(true);
    return persona ? Number(String(persona.edition ?? 'V3').slice(1)) || 3 : 3;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runStyleReview().then(result => {
        console.log(JSON.stringify({ adoptable: result.adoptable, shouldDraft: result.shouldDraft, violations: result.violations }));
        process.exit(0);
    }).catch(error => { console.error(String(error)); process.exit(1); });
}
