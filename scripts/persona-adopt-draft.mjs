// Adopt the latest evolution draft as a new persona version. The draft only
// carries an insert-only section; the core rules of the active persona stay
// untouched. Runs the existing persona-version switch afterwards.
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const directory = process.env.WCB_PERSONA_DIRECTORY ?? fileURLToPath(new URL('../personas/ruanruan/', import.meta.url));
const dataDir = process.env.WCB_DATA_DIR ?? join(homedir(), '.wechat-codex-desktop', 'app');
const drafts = join(dataDir, 'style-drafts', 'latest-draft');

function main() {
    const draft = JSON.parse(readFileSync(join(drafts, 'draft.json'), 'utf8'));
    const section = readFileSync(join(drafts, 'evolution-section.md'), 'utf8').trim();
    if (!section) throw Error('Draft section is empty');
    const active = join(directory, 'prompt-bundle');
    const generate = readFileSync(join(active, 'GENERATE.md'), 'utf8');
    const review = readFileSync(join(active, 'REVIEW.md'), 'utf8');
    const editions = readdirSync(join(directory, 'versions')).filter(name => /^V\d+$/u.test(name)).map(name => Number(name.slice(1)));
    const next = Math.max(...editions, 0) + 1;
    const edition = `V${next}`;
    if (!generate.includes('## 七、')) throw Error('Persona layout changed: section 七 anchor missing');
    const nextGenerate = `${generate.trimEnd()}\n\n## 八、 自进化沉淀\n\n${section}\n`;
    const target = join(directory, 'versions', edition);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'GENERATE.md'), nextGenerate, { mode: 0o600 });
    copyFileSync(join(active, 'REVIEW.md'), join(target, 'REVIEW.md'));
    const files = {
        'GENERATE.md': createHash('sha256').update(nextGenerate).digest('hex'),
        'REVIEW.md': createHash('sha256').update(review).digest('hex'),
    };
    writeFileSync(join(target, 'VERSION.json'), JSON.stringify({ edition, label: `阮阮${edition}`, savedAt: new Date().toISOString().slice(0, 10), files, updatedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
    const switchResult = spawnSync('node', [fileURLToPath(new URL('./persona-version.mjs', import.meta.url)), edition], { stdio: 'pipe', encoding: 'utf8' });
    if (switchResult.status !== 0) throw Error(`persona-version switch failed: ${switchResult.stderr}`);
    return { adopted: edition, from: draft.basedOn ?? `V${next - 1}`, draftAt: draft.at, switch: JSON.parse(switchResult.stdout) };
}
console.log(JSON.stringify(main()));
