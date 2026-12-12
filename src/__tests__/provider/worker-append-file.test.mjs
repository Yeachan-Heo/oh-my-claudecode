/* global process, URL, Buffer */
// The system-prompt append of a provider worker: one channel for the whole append of the wrapper
// (the caller text with the git rule, the project instructions, the worker rule). Default the file
// road (--append-system-prompt-file in the worker-settings directory, mode 600, swept with the
// copies), the fallback road (the caller passed their own --append-system-prompt-file) pushes the
// append as one --append-system-prompt argument under the execve byte budget. An unwritable append
// file refuses the start; a state directory inside a work tree git does not ignore is refused.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile } from './_helpers.mjs';

const WORKER_SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-worker.cjs', import.meta.url));
const RULE_FILE = fileURLToPath(new URL('../../../templates/provider/worker-rule.md', import.meta.url));
const require = createRequire(import.meta.url);
const settingsLib = require('../../../scripts/provider/lib/settings.cjs');
const instructionsLib = require('../../../scripts/provider/lib/instructions.cjs');
const TEAM = { OMC_TEAM_WORKER: 'team-a/worker-1', OMC_TEAM_NAME: 'team-a', OMC_TEAM_ROLE: 'executor' };
const DAY_MS = 86400_000;

describe.skipIf(process.platform === 'win32')('provider worker append file', () => {
  let tmp;
  let realClaude;
  let counter = 0;
  beforeAll(() => {
    tmp = makeTmp('provider-append-');
    realClaude = join(tmp.dir, 'real-claude');
    writeFileSync(realClaude, [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      'const home = process.env.HOME;',
      "fs.writeFileSync(home + '/fake.argv', JSON.stringify(process.argv.slice(2)));",
      'process.exit(0);',
      '',
    ].join('\n'), { mode: 0o755 });
    chmodSync(realClaude, 0o755);
  });
  afterAll(() => tmp.cleanup());

  const fixture = (overrides = {}) => {
    const dir = join(tmp.dir, `f${++counter}`);
    mkdirSync(join(dir, 'home'), { recursive: true });
    const p = writeProfile(dir, overrides, { tuned: true });
    const home = p.env.HOME;
    const run = (extraEnv = {}, args = ['--dangerously-skip-permissions'], { cwd, stdout = [] } = {}) => {
      const env = { ...p.env, OMC_PROVIDER_CLAUDE_BIN: realClaude, ...extraEnv };
      for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
      const r = spawnSync(process.execPath, [WORKER_SCRIPT, ...args], { encoding: 'utf8', env, cwd });
      let argv = null;
      try { argv = JSON.parse(readFileSync(join(home, 'fake.argv'), 'utf8')); } catch { /* claude not called */ }
      return { status: r.status, stderr: r.stderr, stdout: r.stdout, stdoutFile: stdout.join(''), argv, called: argv !== null };
    };
    const state = (env = {}) => {
      const base = env.OMC_PROVIDER_STATE_DIR || join(dir, 'state');
      return join(base, 'worker-settings');
    };
    const rows = (env = {}) => {
      const base = env.OMC_PROVIDER_STATE_DIR || join(dir, 'state');
      const file = join(base, 'workers.jsonl');
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    };
    return { dir, home, state, rows, run };
  };

  const workerRule = (() => { try { return readFileSync(RULE_FILE, 'utf8').trim(); } catch { return ''; } })();

  it('(AF-1) default road: one --append-system-prompt-file in the worker-settings directory (mode 600) carries the git rule, then the project instructions, then the worker rule; the plain --append-system-prompt is gone', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-REPO-AF1\n');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--dangerously-skip-permissions'], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    const at = r.argv.indexOf('--append-system-prompt-file');
    expect(at).toBeGreaterThan(0);
    expect(r.argv).not.toContain('--append-system-prompt');
    const file = r.argv[at + 1];
    expect(file.startsWith(`${f.state()}/worker-prompt-`)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('git config'); // the git rule of the caller append comes first
    expect(text.indexOf('git config')).toBeLessThan(text.indexOf('Contents of'));
    expect(text).toContain(`Contents of ${join(repo, 'CLAUDE.md')} (project instructions)`);
    expect(text).toContain('MARKER-REPO-AF1');
    if (workerRule) expect(text.indexOf('Contents of')).toBeLessThan(text.indexOf(workerRule));
    expect(r.stderr).not.toContain(join(repo, 'CLAUDE.md'));
  });

  it('(AF-2) the caller text of --append-system-prompt (both spellings) is absorbed into the file, one flag in the argv', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--append-system-prompt', 'MARKER-CALLER-AF2', '--append-system-prompt='], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    // Only one spelling survives in the fixture call above (claude keeps the last), so run the equals form on its own:
    const r2 = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--append-system-prompt=MARKER-CALLER-EQ-AF2'], { cwd: repo });
    expect(r2.status, r2.stderr).toBe(0);
    const text = readFileSync(r2.argv[r2.argv.indexOf('--append-system-prompt-file') + 1], 'utf8');
    expect(text.startsWith('MARKER-CALLER-EQ-AF2\n')).toBe(true);
    expect(text).toContain('git config');
    expect(r2.argv.filter((a) => a === '--append-system-prompt' || a.startsWith('--append-system-prompt=')).length).toBe(0);
  });

  it('(AF-3) fallback road: the caller passed their own --append-system-prompt-file, the append goes as one --append-system-prompt argument and no second file flag is added', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-REPO-AF3\n');
    const own = join(f.dir, 'own-append.txt');
    writeFileSync(own, 'MARKER-OWN-AF3\n');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--append-system-prompt-file', own], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.argv).not.toContain('--append-system-prompt-file='); // no file the wrapper wrote
    expect(r.argv.indexOf('--append-system-prompt-file')).toBeGreaterThanOrEqual(0);
    const k = r.argv.indexOf('--append-system-prompt');
    expect(k).toBeGreaterThan(0);
    const text = r.argv[k + 1];
    expect(text).toContain('MARKER-REPO-AF3');
    expect(text).toContain('git config');
    expect(r.argv).toEqual([...r.argv.slice(0, k), '--append-system-prompt', text, ...r.argv.slice(k + 2)]); // exactly one plain spelling
  });

  it('(AF-4) fallback budget: an instruction section over the execve byte budget is skipped whole with one stderr line naming the limit, the start goes on', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'CLAUDE.md'), 'x'.repeat(instructionsLib.TOTAL_LIMIT_ARG));
    const own = join(f.dir, 'own-append.txt');
    writeFileSync(own, 'MARKER-OWN-AF4\n');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--append-system-prompt-file', own], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain(`${join(repo, 'CLAUDE.md')} not carried`);
    expect(r.stderr).toContain('execve');
    const k = r.argv.indexOf('--append-system-prompt');
    expect(r.argv[k + 1]).not.toContain('Contents of');
  });

  it('(AF-5) an unwritable append file refuses the start with a readable line (exit 2, ENAMETOOLONG past the path limit), no session starts and no start row is written', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    // A state directory whose worker-settings directory sits just under the path length limit: the
    // settings copy (worker-*.json) still fits, the worker-prompt-*.txt name beside it (7 characters
    // longer) runs past the 4096-byte path limit.
    const nameLen = 'worker-prompt-team-a-worker-1-0000000000000-aaaaaaaa.txt'.length;
    const settingsDirLen = 4096 - nameLen + 1; // the settings copy (7 characters shorter) fits, the append file does not
    const components = [];
    let remaining = settingsDirLen - '/worker-settings'.length - join(tmp.dir, '').length - 1;
    while (remaining > 240) { components.push('d'.repeat(240)); remaining -= 241; }
    if (remaining > 0) components.push('d'.repeat(remaining));
    const stateDir = join(tmp.dir, ...components);
    expect(stateDir.length).toBe(settingsDirLen - '/worker-settings'.length);
    mkdirSync(stateDir, { recursive: true });
    const env = { ...TEAM, ANTHROPIC_API_KEY: 'x', OMC_PROVIDER_STATE_DIR: stateDir };
    const r = f.run(env, [], { cwd: repo });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('cannot be written');
    expect(r.stderr).toContain('ENAMETOOLONG');
    expect(r.stderr).not.toMatch(/\n\s+at /); // a readable line, no stack trace
    expect(r.called).toBe(false);
    expect(f.rows(env).some((x) => x.started_with)).toBe(false); // the refusal happens before the start row
    expect(f.rows(env).at(-1)).toMatchObject({ result: 'aborted-bad-config', session_id: null, reason: expect.stringContaining('cannot be written') }); // the refusal leaves its row
    const copies = readdirSync(join(stateDir, 'worker-settings'));
    expect(copies.some((name) => /^worker-.*\.json$/.test(name))).toBe(true); // the settings copy of the refused start is there for the cleanup
  });

  it('(AF-6) a state directory inside a work tree that git does not ignore is refused (exit 2, the copy or the append file could be committed); with the file shapes ignored the start goes on', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(join(repo, 'state-put'), { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(join(repo, '.gitignore'), 'state-put/worker-settings/worker-*.json\n');
    const env = { ...TEAM, ANTHROPIC_API_KEY: 'x', OMC_PROVIDER_STATE_DIR: join(repo, 'state-put') };
    const refused = f.run(env, [], { cwd: repo });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('lies inside the work tree');
    expect(refused.called).toBe(false);
    expect(f.rows(env).at(-1)).toMatchObject({ result: 'aborted-bad-config', session_id: null, reason: expect.stringContaining('lies inside the work tree') }); // the refusal leaves its row
    // The append-file shape joins: with only the json shapes ignored the append file probe refuses.
    writeFileSync(join(repo, '.gitignore'), 'state-put/worker-settings/worker-prompt-*-*.txt\n');
    const refused2 = f.run(env, [], { cwd: repo });
    expect(refused2.status).toBe(2);
    expect(refused2.stderr).toContain('lies inside the work tree');
    // Both shapes ignored: the start goes on.
    writeFileSync(join(repo, '.gitignore'), 'state-put/worker-settings/worker-*.json\nstate-put/worker-settings/worker-prompt-*-*.txt\n');
    const ok = f.run(env, [], { cwd: repo });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.called).toBe(true);
    // The whole directory ignored: the start goes on too.
    writeFileSync(join(repo, '.gitignore'), 'state-put/\n');
    const ok2 = f.run(env, [], { cwd: repo });
    expect(ok2.status, ok2.stderr).toBe(0);
  });

  it('(AF-7) no instructions and no rule: the append is still one file with the git rule; the sweep removes the append files with the copies after two days', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    const file = r.argv[r.argv.indexOf('--append-system-prompt-file') + 1];
    expect(readFileSync(file, 'utf8')).toContain('git config');
    if (workerRule) expect(readFileSync(file, 'utf8')).toContain(workerRule);
    // The sweep: a stale append file and a stale copy go, a fresh one stays.
    const dir = f.state();
    const stale = join(dir, 'worker-prompt-team-a-worker-1-0000000000000-aaaaaaaa.txt');
    writeFileSync(stale, 'x');
    utimesSync(stale, new Date(Date.now() - 3 * DAY_MS), new Date(Date.now() - 3 * DAY_MS));
    settingsLib.sweepCopies(dir);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(file)).toBe(true);
  });

  it('(AF-8) a Claude role reads no instructions and gets no append file: the arguments stay as they are', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-REPO-AF8\n');
    const r = f.run({ ...TEAM, OMC_TEAM_ROLE: 'code-reviewer', ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.argv).not.toContain('--append-system-prompt-file');
    expect(r.argv.join(' ')).not.toContain('MARKER-REPO-AF8');
    expect(r.stderr).not.toContain(join(repo, 'CLAUDE.md'));
  });
  it('(AF-9) two --append-system-prompt values of the caller are both absorbed', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--append-system-prompt', 'MARKER-A-AF9', '--append-system-prompt', 'MARKER-B-AF9'], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.argv.filter((a) => a === '--append-system-prompt' || a.startsWith('--append-system-prompt='))).toEqual([]);
    const text = readFileSync(r.argv[r.argv.indexOf('--append-system-prompt-file') + 1], 'utf8');
    expect(text).toContain('MARKER-A-AF9');
    expect(text).toContain('MARKER-B-AF9');
  });
  it('(AF-10) fallback road: the caller append shrinks the execve budget of the instructions; a section that would push the one argument past the execve bound is skipped with one line, a smaller section is carried', () => {
    const f = fixture();
    const caller = 'c'.repeat(90 * 1024);
    const own = join(f.dir, 'own-append.txt');
    writeFileSync(own, 'MARKER-OWN-AF10\n');
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'CLAUDE.md'), 'b'.repeat(50 * 1024));
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--append-system-prompt-file', own, '--append-system-prompt', caller], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain(`${join(repo, 'CLAUDE.md')} not carried`);
    const k = r.argv.indexOf('--append-system-prompt');
    expect(r.argv[k + 1]).not.toContain('Contents of');
    expect(Buffer.byteLength(r.argv[k + 1], 'utf8')).toBeLessThan(131072);
    // A smaller instruction set still rides along beside the same caller text.
    const repo2 = join(f.dir, 'repo2');
    mkdirSync(repo2, { recursive: true });
    writeFileSync(join(repo2, 'CLAUDE.md'), 'MARKER-SMALL-AF10\n');
    const r2 = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--append-system-prompt-file', own, '--append-system-prompt', caller], { cwd: repo2 });
    expect(r2.status, r2.stderr).toBe(0);
    const k2 = r2.argv.indexOf('--append-system-prompt');
    expect(r2.argv[k2 + 1]).toContain('MARKER-SMALL-AF10');
    expect(Buffer.byteLength(r2.argv[k2 + 1], 'utf8')).toBeLessThan(131072);
  });
  // A fallback road start (the caller passed their own --append-system-prompt-file) with a worker
  // rule file of the given text; returns the run and the byte length of the one append argument.
  const fallbackRun = (ruleText, claudeText, instructionText, extra = {}) => {
    const ruleFile = join(tmp.dir, `rule-${counter + 1}.md`);
    writeFileSync(ruleFile, ruleText);
    const f = fixture({ worker: { ruleFile } });
    const own = join(f.dir, 'own-append.txt');
    writeFileSync(own, 'MARKER-OWN\n');
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    if (instructionText !== null) writeFileSync(join(repo, 'CLAUDE.md'), instructionText);
    const args = ['--append-system-prompt-file', own, ...(claudeText ? ['--append-system-prompt', claudeText] : [])];
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x', ...extra }, args, { cwd: repo });
    const k = r.argv ? r.argv.indexOf('--append-system-prompt') : -1;
    return { f, repo, r, text: k >= 0 ? r.argv[k + 1] : null, bytes: k >= 0 ? Buffer.byteLength(r.argv[k + 1], 'utf8') : null };
  };
  it('(AF-12) fallback budget counts the worker rule: instructions that fit beside the caller text alone but not beside the rule are skipped whole, so the one argument stays under the execve bound; a smaller section is carried beside the rule', () => {
    const rule = `MARKER-RULE-AF12 ${'r'.repeat(30 * 1024)}`;
    const big = fallbackRun(rule, '', `${'x'.repeat(105000)}\n`);
    expect(big.r.status, big.r.stderr).toBe(0);
    expect(big.r.stderr).toContain(`${join(big.repo, 'CLAUDE.md')} not carried`);
    expect(big.text).toContain('MARKER-RULE-AF12');
    expect(big.text).not.toContain('Contents of');
    expect(big.bytes).toBeLessThanOrEqual(instructionsLib.ARG_BYTE_LIMIT);
    const small = fallbackRun(rule, '', `MARKER-SMALL-AF12 ${'y'.repeat(60000)}\n`);
    expect(small.r.status, small.r.stderr).toBe(0);
    expect(small.text).toContain('MARKER-SMALL-AF12');
    expect(small.text.indexOf('Contents of')).toBeLessThan(small.text.indexOf('MARKER-RULE-AF12'));
    expect(small.bytes).toBeLessThanOrEqual(instructionsLib.ARG_BYTE_LIMIT);
  });
  it('(AF-13) the rule is counted in bytes of UTF-8, not in characters: a multi-byte rule takes its byte size off the instruction budget', () => {
    const rule = `MARKER-RULE-AF13 ${'\u0119'.repeat(20000)}`; // 20017 characters, 40017 bytes
    const big = fallbackRun(rule, '', `${'x'.repeat(95000)}\n`);
    expect(big.r.status, big.r.stderr).toBe(0);
    expect(big.text).not.toContain('Contents of');
    expect(big.bytes).toBeLessThanOrEqual(instructionsLib.ARG_BYTE_LIMIT);
    const fits = fallbackRun(rule, '', `MARKER-FITS-AF13 ${'z'.repeat(60000)}\n`);
    expect(fits.r.status, fits.r.stderr).toBe(0);
    expect(fits.text).toContain('MARKER-FITS-AF13');
    expect(fits.bytes).toBeLessThanOrEqual(instructionsLib.ARG_BYTE_LIMIT);
  });
  it('(AF-14) a worker rule that alone exceeds one execve argument refuses the fallback start with a readable line and an aborted-bad-config row, claude is not started; the file road carries the same rule', () => {
    const rule = `MARKER-RULE-AF14 ${'r'.repeat(140000)}`;
    const refused = fallbackRun(rule, '', null);
    expect(refused.r.status).toBe(2);
    expect(refused.r.called).toBe(false);
    expect(refused.r.stderr).toContain('execve argument');
    expect(refused.r.stderr).toContain('worker rule');
    expect(refused.f.rows().some((row) => row.result === 'aborted-bad-config' && String(row.reason).includes('execve argument'))).toBe(true);
    // The file road has no execve bound: the same rule rides in the append file.
    const ruleFile = join(tmp.dir, 'rule-af14-file.md');
    writeFileSync(ruleFile, rule);
    const f = fixture({ worker: { ruleFile } });
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--dangerously-skip-permissions'], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(r.argv[r.argv.indexOf('--append-system-prompt-file') + 1], 'utf8')).toContain('MARKER-RULE-AF14');
  });
  it('(AF-15) the parts together are bounded: the caller text and the rule that each fit but sum over the bound refuse the start, and the sum exactly at the bound starts', () => {
    const caller = 'c'.repeat(100000);
    const probe = fallbackRun('r'.repeat(1000), caller, null);
    expect(probe.r.status, probe.r.stderr).toBe(0);
    const overhead = probe.bytes - 100000 - 1000; // what the starter adds around the two parts (its own rule text and the separators)
    const exact = fallbackRun('r'.repeat(instructionsLib.ARG_BYTE_LIMIT - overhead - 100000), caller, null);
    expect(exact.r.status, exact.r.stderr).toBe(0);
    expect(exact.bytes).toBe(instructionsLib.ARG_BYTE_LIMIT);
    const over = fallbackRun('r'.repeat(instructionsLib.ARG_BYTE_LIMIT - overhead - 100000 + 1), caller, null);
    expect(over.r.status).toBe(2);
    expect(over.r.called).toBe(false);
    expect(over.r.stderr).toContain('execve argument');
  });
  it('(AF-11) the gitignore probe judges the exact files of this start: ignore rules that name only the old probe shapes refuse the start, rules that name the real files do not', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(join(repo, 'state-put'), { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const env = { ...TEAM, ANTHROPIC_API_KEY: 'x', OMC_PROVIDER_STATE_DIR: join(repo, 'state-put') };
    writeFileSync(join(repo, '.gitignore'), 'worker-probe-*\nworker-prompt-probe-*\n');
    const refused = f.run(env, [], { cwd: repo });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('lies inside the work tree');
    expect(refused.called).toBe(false);
    writeFileSync(join(repo, '.gitignore'), 'state-put/worker-settings/worker-team-a-worker-1-*.json\nstate-put/worker-settings/worker-prompt-team-a-worker-1-*.txt\n');
    const ok = f.run(env, [], { cwd: repo });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.called).toBe(true);
  });
  it('(AF-12) fallback road: the probe judges only the files this start writes: a gitignore that names just the settings copy lets the fallback start through and still refuses the file-road start', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(join(repo, 'state-put'), { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const env = { ...TEAM, ANTHROPIC_API_KEY: 'x', OMC_PROVIDER_STATE_DIR: join(repo, 'state-put') };
    writeFileSync(join(repo, '.gitignore'), 'state-put/worker-settings/worker-*.json\n');
    const own = join(f.dir, 'own-append-af12.txt');
    writeFileSync(own, 'MARKER-OWN-AF12\n');
    // The fallback road writes no append file of its own, so the unignored prompt-file shape must not refuse it.
    const fallback = f.run(env, ['--append-system-prompt-file', own], { cwd: repo });
    expect(fallback.status, fallback.stderr).toBe(0);
    expect(fallback.called).toBe(true);
    unlinkSync(join(f.home, 'fake.argv')); // the argv of the fallback run must not count as a call of the refused run
    // The file road really writes the append file there, so the same rules refuse it.
    const fileRoad = f.run(env, [], { cwd: repo });
    expect(fileRoad.status).toBe(2);
    expect(fileRoad.stderr).toContain('lies inside the work tree');
    expect(fileRoad.called).toBe(false);
  });
  it('(AF-13) the absorption scans the options before `--` only: an --append-system-prompt (both spellings) in the positional suffix stays task text, the suffix survives verbatim', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const suffix = ['--', 'MARKER-TASK-AF13', '--append-system-prompt', 'MARKER-AFTER-AF13'];
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--dangerously-skip-permissions', ...suffix], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    const at = r.argv.indexOf('--append-system-prompt-file');
    expect(at).toBeGreaterThan(0);
    expect(readFileSync(r.argv[at + 1], 'utf8')).not.toContain('MARKER-AFTER-AF13');
    expect(r.argv.slice(r.argv.indexOf('--'))).toEqual(suffix);
    const r2 = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--dangerously-skip-permissions', '--', 'MARKER-TASK-AF13', '--append-system-prompt=MARKER-EQ-AF13'], { cwd: repo });
    expect(r2.status, r2.stderr).toBe(0);
    const at2 = r2.argv.indexOf('--append-system-prompt-file');
    expect(readFileSync(r2.argv[at2 + 1], 'utf8')).not.toContain('MARKER-EQ-AF13');
    expect(r2.argv.slice(r2.argv.indexOf('--'))).toEqual(['--', 'MARKER-TASK-AF13', '--append-system-prompt=MARKER-EQ-AF13']);
  });
  it('(AF-14) the fixed model and effort are stripped from the option prefix before `--` only: a --model/--effort pair in the positional suffix stays task text, and a resume word there does not drop the --session-id', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const suffix = ['--', 'MARKER-TASK-AF14', '--model', 'MARKER-MODEL-AF14', '--effort', 'MARKER-EFFORT-AF14'];
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--dangerously-skip-permissions', ...suffix], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.argv.slice(r.argv.indexOf('--'))).toEqual(suffix); // the task text survives verbatim
    expect(r.argv.indexOf('--model')).toBeLessThan(r.argv.indexOf('--')); // the profile model sits in the option prefix
    expect(r.argv[r.argv.indexOf('--model') + 1]).toBe('haiku');
    expect(r.argv[r.argv.indexOf('--effort') + 1]).toBe('max');
    const suffix2 = ['--', 'MARKER-TASK-AF14', '-c'];
    const r2 = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--dangerously-skip-permissions', ...suffix2], { cwd: repo });
    expect(r2.status, r2.stderr).toBe(0);
    expect(r2.argv.slice(r2.argv.indexOf('--'))).toEqual(suffix2);
    expect(r2.argv).toContain('--session-id'); // a resume element in the task text is task text, the session keeps its id
  });
  it('(AF-15) the absorption keeps the caller order across the two spellings: an equals value before a spaced value reaches the append first', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--dangerously-skip-permissions', '--append-system-prompt=MARKER-FIRST-AF15', '--append-system-prompt', 'MARKER-SECOND-AF15'], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    const at = r.argv.indexOf('--append-system-prompt-file');
    expect(at).toBeGreaterThan(0);
    const text = readFileSync(r.argv[at + 1], 'utf8');
    expect(text).toContain('MARKER-FIRST-AF15');
    expect(text).toContain('MARKER-SECOND-AF15');
    expect(text.indexOf('MARKER-FIRST-AF15')).toBeLessThan(text.indexOf('MARKER-SECOND-AF15')); // the argv order, not the order of the two loops
    expect(r.argv.slice(0, r.argv.indexOf('--')).join(' ')).not.toContain('MARKER-'); // both occurrences absorbed from the option prefix
    const r2 = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--dangerously-skip-permissions', '--append-system-prompt', 'MARKER-THIRD-AF15', '--append-system-prompt=MARKER-FOURTH-AF15', '--append-system-prompt=MARKER-FIFTH-AF15'], { cwd: repo });
    expect(r2.status, r2.stderr).toBe(0);
    const text2 = readFileSync(r2.argv[r2.argv.indexOf('--append-system-prompt-file') + 1], 'utf8');
    for (const marker of ['MARKER-THIRD-AF15', 'MARKER-FOURTH-AF15', 'MARKER-FIFTH-AF15']) expect(text2).toContain(marker);
    expect(text2.indexOf('MARKER-THIRD-AF15')).toBeLessThan(text2.indexOf('MARKER-FOURTH-AF15'));
    expect(text2.indexOf('MARKER-FOURTH-AF15')).toBeLessThan(text2.indexOf('MARKER-FIFTH-AF15'));
  });
});
