import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
import { copyHookLibDir } from './helpers/hook-lib.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'boss-agy.mjs');
const QUESTION = "agy ran out (or failed) on this task. Switch to Claude's own helpers?";
const MODELS = [
  'gemini-pro-orchestrator-neon  Orchestrator (Neon)',
  'gemini-4-neon-xhigh           Gemini Neon (XHigh)',
  'gemini-4-neon-high            Gemini Neon (High)',
  'gemini-helium-high            Gemini Helium (High)',
  'gemini-3.1-pro-high           Gemini 3.1 Pro (High)',
].join('\n');

// Fake CLI: logs every call, then answers from the FAKE_* variables. The task prompt is the last argument.
const FAKE_CLI = `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify([require('path').basename(process.argv[1]), ...args]) + '\\n');
if (args[0] === 'usage') { process.stdout.write(process.env.FAKE_USAGE); process.exit(Number(process.env.FAKE_USAGE_EXIT || 0)); }
if (args[0] === 'models') { process.stdout.write(process.env.FAKE_MODELS); process.exit(0); }
if (process.env.FAKE_LEFTOVER) require('child_process').spawn(process.execPath, ['-e', "setTimeout(() => require('fs').writeFileSync('src/late.ts', 'late'), 2000)"], { stdio: 'inherit' });
if (process.env.FAKE_WRITE) fs.writeFileSync(process.env.FAKE_WRITE, 'written by agy');
if (process.env.FAKE_HANG) setTimeout(() => {}, 60000);
else { process.stdout.write(process.env.FAKE_RESULT); process.exit(Number(process.env.FAKE_EXIT || 0)); }
`;

function usage(weekly: number | undefined, fiveHour: number | undefined, thirdParty = 1): string {
  const bucket = (id: string, remaining_fraction: number | undefined) => ({ id, remaining_fraction, reset_time: '2026-12-30T00:00:00Z' });
  return JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [bucket('gemini-weekly', weekly), bucket('gemini-5h', fiveHour)] },
          { name: 'Claude and GPT models', buckets: [bucket('3p-weekly', thirdParty)] },
        ],
      },
    },
  });
}

describe.skipIf(process.platform === 'win32')('boss-agy.mjs with a fake agy', () => {
  let dir: string;
  let bin: string;
  let log: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'boss-agy-'));
    bin = join(dir, 'bin');
    log = join(dir, 'calls.log');
    mkdirSync(bin);
    mkdirSync(join(dir, 'src'));
    // Every other helper CLI is a fake too, so starting one would show up in the log.
    for (const name of ['agy', 'claude', 'codex', 'gemini', 'grok', 'cursor-agent', 'muse']) {
      writeFileSync(join(bin, name), FAKE_CLI);
      chmodSync(join(bin, name), 0o755);
    }
    writeFileSync(join(dir, 'brief.md'), 'Add the feature');
    writeFileSync(join(dir, 'src', 'a.ts'), 'original');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const TASK = ['--level', 'normal', '--task', 'brief.md', '--files', 'src'];
  const fakeEnv = (env: Record<string, string>) => ({
    ...process.env,
    PATH: `${bin}${delimiter}/usr/bin${delimiter}/bin`,
    FAKE_LOG: log,
    FAKE_USAGE: usage(0.8, 0.9),
    FAKE_MODELS: MODELS,
    FAKE_RESULT: JSON.stringify({ status: 'SUCCESS', response: 'done' }),
    FAKE_WRITE: join(dir, 'src', 'a.ts'),
    OMC_ANTIGRAVITY_TIMEOUT_MS: '',
    OMC_SECURITY: '',
    ...env,
  });

  function run(env: Record<string, string> = {}, args = TASK) {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8', env: fakeEnv(env) });
    const calls: string[][] = existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      : [];
    return { ...result, calls, json: result.stdout ? JSON.parse(result.stdout) : undefined };
  }

  /** Every refusal hands the decision to the user and starts no other helper. */
  function expectAskUser(result: ReturnType<typeof run>, reason: string) {
    expect(result.status).toBe(3);
    expect(result.json).toMatchObject({ outcome: 'ask_user', reason, question: QUESTION });
    expect(result.calls.filter(([name]) => name !== 'agy')).toEqual([]);
  }

  const started = (result: ReturnType<typeof run>) => result.calls.filter((call) => call.includes('-p'));

  it('checks quota, picks a model, then launches agy with upstream flags and accepts a real change', () => {
    const result = run();
    expect(result.status).toBe(0);
    expect(result.json).toEqual({ outcome: 'accepted', model: 'gemini-helium-high', changed: [join('src', 'a.ts')], outside: expect.any(Array), response: 'done' });
    expect(result.calls).toEqual([
      ['agy', 'usage', '--json'],
      ['agy', 'models'],
      ['agy', '--dangerously-skip-permissions', '--model', 'gemini-helium-high', '--output-format', 'json', '-p', 'Add the feature'],
    ]);
  });

  it('uses Gemini Neon for a hard task', () => {
    expect(run({}, ['--level', 'hard', '--task', 'brief.md', '--files', 'src']).json.model).toBe('gemini-4-neon-high');
  });

  it('accepts a file agy creates', () => {
    const result = run({ FAKE_WRITE: join(dir, 'src', 'new.ts') }, ['--level', 'normal', '--task', 'brief.md', '--files', 'src/new.ts']);
    expect(result.json).toMatchObject({ outcome: 'accepted', changed: [join('src', 'new.ts')] });
  });

  it.each([
    ['weekly limit low', usage(0.09, 0.9)],
    ['five-hour limit low', usage(0.9, 0)],
  ])('stops before launching when the %s', (_name, FAKE_USAGE) => {
    const result = run({ FAKE_USAGE });
    expectAskUser(result, 'quota_low');
    expect(started(result)).toEqual([]);
  });

  it('runs at exactly 10% and ignores the Claude and GPT quota', () => {
    expect(run({ FAKE_USAGE: usage(0.1, 0.1, 0) }).json.outcome).toBe('accepted');
  });

  it.each([
    ['a missing fraction', usage(undefined, 0.9), '0'],
    ['no Gemini buckets', JSON.stringify({ command: { data: { groups: [] } } }), '0'],
    ['broken JSON', 'quota info unavailable', '0'],
    ['a failing usage command', usage(0.9, 0.9), '1'],
  ])('stops before launching on %s', (_name, FAKE_USAGE, FAKE_USAGE_EXIT) => {
    const result = run({ FAKE_USAGE, FAKE_USAGE_EXIT });
    expectAskUser(result, 'quota_unknown');
    expect(started(result)).toEqual([]);
  });

  it('stops instead of swapping models when the wanted one is not listed', () => {
    const result = run({ FAKE_MODELS: 'gemini-helium-high  Gemini Helium (High)' }, ['--level', 'hard', '--task', 'brief.md', '--files', 'src']);
    expectAskUser(result, 'model_unavailable');
    expect(started(result)).toEqual([]);
  });

  it('rejects exit 0 and SUCCESS when no task file changed', () => {
    expectAskUser(run({ FAKE_WRITE: '' }), 'no_changes');
  });

  it('reports a change outside the task files instead of counting it, even in a file that was already dirty', () => {
    spawnSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, 'other.ts'), 'uncommitted user work');
    const result = run({ FAKE_WRITE: join(dir, 'other.ts') });
    expectAskUser(result, 'no_changes');
    expect(result.json.outside).toContain('other.ts');
  });

  it.each(['src/debug.log', '.omc/state.json'])('does not count %s as work', (file) => {
    spawnSync('git', ['init', '-q'], { cwd: dir });
    mkdirSync(join(dir, '.omc'));
    writeFileSync(join(dir, '.gitignore'), '*.log');
    expectAskUser(run({ FAKE_WRITE: join(dir, file) }, ['--level', 'normal', '--task', 'brief.md', '--files', 'src', '--files', '.omc']), 'no_changes');
  });

  it.each([
    ['a non-zero exit', { FAKE_EXIT: '1' }],
    ['an ERROR status with exit 0', { FAKE_RESULT: JSON.stringify({ status: 'ERROR', error: 'quota reached' }) }],
    ['no output with exit 0', { FAKE_RESULT: '' }],
  ])('rejects %s and reports files left changed', (_name, env) => {
    const result = run(env);
    expectAskUser(result, 'agy_failed');
    expect(result.json.changed).toEqual([join('src', 'a.ts')]);
  });

  it('kills a hung agy', () => {
    expectAskUser(run({ FAKE_HANG: '1', OMC_ANTIGRAVITY_TIMEOUT_MS: '1500' }), 'timeout');
  });

  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

  it('accepts a finished run at once and stops what agy left running', async () => {
    const start = Date.now();
    expect(run({ FAKE_LEFTOVER: '1' }).json.outcome).toBe('accepted');
    expect(Date.now() - start).toBeLessThan(2000);
    await pause(2500);
    expect(existsSync(join(dir, 'src', 'late.ts'))).toBe(false);
  });

  it('stops agy and its children when the script itself is stopped', async () => {
    const child = spawn(process.execPath, [SCRIPT, ...TASK], { cwd: dir, stdio: 'ignore', env: fakeEnv({ FAKE_HANG: '1', FAKE_LEFTOVER: '1' }) });
    const closed = new Promise((done) => child.on('close', done));
    while (readFileSync(join(dir, 'src', 'a.ts'), 'utf8') === 'original') await pause(20);
    child.kill('SIGTERM');
    await closed;
    await pause(2500);
    expect(existsSync(join(dir, 'src', 'late.ts'))).toBe(false);
  });

  it('asks when agy is not installed', () => {
    rmSync(join(bin, 'agy'));
    expectAskUser(run(), 'agy_missing');
  });

  it.each([
    ['an unknown level', ['--level', 'easy', '--task', 'brief.md', '--files', 'src']],
    ['no files', ['--level', 'normal', '--task', 'brief.md']],
    ['a path outside the project', ['--level', 'normal', '--task', 'brief.md', '--files', '../elsewhere']],
    ['a missing brief', ['--level', 'normal', '--task', 'nope.md', '--files', 'src']],
  ])('refuses %s without calling agy', (_name, args) => {
    const result = run({}, args);
    expect(result.status).toBe(2);
    expect(result.calls).toEqual([]);
  });
});

describe('/boss command', () => {
  const command = readFileSync(join(ROOT, 'commands', 'boss.md'), 'utf8');

  it('asks the agreed question before it allows Claude executors', () => {
    const question = command.indexOf(QUESTION);
    expect(question).toBeGreaterThan(-1);
    expect(command.indexOf('oh-my-claudecode:executor')).toBeGreaterThan(question);
  });

  it.each(['scripts', 'templates/hooks'])('keeps words in the goal from starting another mode (%s)', (folder) => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-hook-'));
    try {
      let script = join(ROOT, folder, 'keyword-detector.mjs');
      if (folder === 'templates/hooks') {
        // The template runs from an installed layout, next to the shared hook lib.
        copyHookLibDir(join(dir, 'hooks', 'lib'));
        cpSync(join(ROOT, folder), join(dir, 'hooks'), { recursive: true });
        provisionStandaloneStateLockBridge(ROOT, join(dir, 'hooks', 'lib', 'state-lock.mjs'));
        script = join(dir, 'hooks', 'keyword-detector.mjs');
      }
      const hook = (prompt: string) => spawnSync(process.execPath, [script], {
        cwd: dir,
        encoding: 'utf8',
        input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: dir, session_id: 'boss', prompt }),
        env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: join(dir, '.claude'), OMC_STATE_DIR: '', CLAUDE_PLUGIN_ROOT: '', DISABLE_OMC: '', OMC_SKIP_HOOKS: '' },
      }).stdout;

      for (const name of ['/boss', '/oh-my-claudecode:boss']) {
        expect(JSON.parse(hook(`${name} build me a CLI tool with tdd`))).toEqual({ continue: true, suppressOutput: true });
      }
      expect(existsSync(join(dir, '.omc', 'state', 'sessions', 'boss', 'autopilot-state.json'))).toBe(false);
      expect(hook('/autopilot build me a CLI tool')).toContain('[MAGIC KEYWORD: AUTOPILOT]');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
