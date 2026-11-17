import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

test('the local version command switches both prompts, reports the active edition, and leaves a valid pair on failure', t => {
  const directory = mkdtempSync(join(tmpdir(), 'persona-selector-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const edition of ['V1', 'V2']) {
    const folder = join(directory, 'versions', edition); mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'VERSION.json'), JSON.stringify({ edition }));
    for (const name of ['GENERATE.md', 'REVIEW.md']) writeFileSync(join(folder, name), `${edition}:${name}`);
  }
  const run = action => spawnSync(process.execPath, [resolve('scripts/persona-version.mjs'), action], {
    env: { ...process.env, WCB_PERSONA_DIRECTORY: directory }, encoding: 'utf8', timeout: 5000 });
  for (const edition of ['V1', 'V2', 'V1']) {
    const result = run(edition); assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).edition, edition);
    assert.equal(JSON.parse(run('status').stdout).edition, edition);
    const folder = realpathSync(join(directory, 'prompt-bundle'));
    for (const name of ['GENERATE.md', 'REVIEW.md']) assert.equal(readFileSync(join(folder, name), 'utf8'), `${edition}:${name}`);
  }
  for (const action of ['V3', '../V2', 'V0']) {
    assert.notEqual(run(action).status, 0);
    assert.equal(JSON.parse(run('status').stdout).edition, 'V1');
  }
  writeFileSync(join(directory, 'versions/V2/REVIEW.md'), '');
  assert.notEqual(run('V2').status, 0);
  assert.equal(JSON.parse(run('status').stdout).edition, 'V1');
});
