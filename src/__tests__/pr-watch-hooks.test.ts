import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addWatch, mutateRecord, readRecord } from '../features/pr-watch/store.js';

// The hook scripts import the compiled store from dist/, so this suite needs `npm run build` first.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_STORE = join(REPO_ROOT, 'dist', 'features', 'pr-watch', 'store.js');
const POST_TOOL = join(REPO_ROOT, 'scripts', 'post-tool-verifier.mjs');
const WAKE = join(REPO_ROOT, 'scripts', 'pr-watch-wake.mjs');

interface Run { code: number | null; stdout: string; stderr: string; ms: number }

function run(script: string, args: string[], env: NodeJS.ProcessEnv, stdin: string, timeoutMs = 60_000): Promise<Run> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Date.now() - started });
    });
    // A hook that exits before reading its payload closes the pipe: that is not a failure of the run.
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin);
  });
}

describe('pr-watch hooks', () => {
  let base: string;
  let proj: string;
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeAll(() => {
    if (!existsSync(DIST_STORE)) throw new Error('dist/ is missing; build first: npm run build');
  });

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'pr-watch-hooks-'));
    proj = join(base, 'proj');
    home = join(base, 'home');
    mkdirSync(proj, { recursive: true });
    mkdirSync(home, { recursive: true });
    env = {
      PATH: process.env.PATH,
      HOME: home,
      OMC_HOME: home,
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      OMC_PR_WATCH: '1',
      LANG: 'C.UTF-8',
    };
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'https://github.com/acme/app/pull/12', cwd: proj, sessionId: 's1', nowMs: 1 }, join(home, 'state', 'pr-watch'));
    mutateRecord('acme', 'app', 12, (rec) => {
      rec.pending.push({ kind: 'ci_failure', key: 'ci_failure:abc', summary: 'PR #12 ci_failure: failing checks: build' });
    }, join(home, 'state', 'pr-watch'));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('PostToolUse adds the pending PR event as additionalContext once', async () => {
    const payload = JSON.stringify({ session_id: 's1', cwd: proj, tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'a', stderr: '', interrupted: false, isImage: false } });
    const first = await run(POST_TOOL, [], env, payload);
    expect(first.code).toBe(0);
    const context = String(JSON.parse(first.stdout).hookSpecificOutput?.additionalContext ?? '');
    expect(context).toContain('ci_failure');
    expect(context).toContain('#12');
    const second = await run(POST_TOOL, [], env, payload);
    expect(second.stdout).not.toContain('ci_failure');
  });

  it('the wake hook exits 2 with the event on stderr and marks it delivered', async () => {
    const result = await run(WAKE, [], { ...env, OMC_PR_WATCH_WAKE_MAX_MS: '20000' }, JSON.stringify({ session_id: 's1', cwd: proj }), 30_000);
    expect({ code: result.code, stderr: result.stderr }).toMatchObject({ code: 2 });
    expect(result.stderr).toContain('[omc pr-watch]');
    expect(result.stderr).toContain('ci_failure');
    expect(result.stderr).toContain('#12');
    expect(readRecord('acme', 'app', 12, join(home, 'state', 'pr-watch'))?.delivered).toHaveLength(1);
  }, 40_000);

  it('the wake hook writes the events that fit in 600 bytes and leaves the rest pending in order', async () => {
    const summaries = ['A', 'B', 'C'].map((tag) => `${tag}: ${'x'.repeat(250)}`);
    mutateRecord('acme', 'app', 12, (rec) => {
      rec.pending = summaries.map((summary, index) => ({ kind: 'comments' as const, key: `comments:${index}`, summary }));
    }, join(home, 'state', 'pr-watch'));

    const result = await run(WAKE, [], { ...env, OMC_PR_WATCH_WAKE_MAX_MS: '20000' }, JSON.stringify({ session_id: 's1', cwd: proj }), 30_000);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain(summaries[1]);
    expect(result.stderr).not.toContain('C: ');
    const record = readRecord('acme', 'app', 12, join(home, 'state', 'pr-watch'));
    expect(record?.delivered.map((event) => event.summary)).toEqual(summaries.slice(0, 2));
    expect(record?.pending.map((event) => event.summary)).toEqual([summaries[2]]);
  }, 40_000);

  it('the wake hook cuts one event longer than 600 bytes and delivers it, so the queue moves on', async () => {
    const long = `L: ${'y'.repeat(900)}`;
    mutateRecord('acme', 'app', 12, (rec) => {
      rec.pending = [{ kind: 'comments' as const, key: 'comments:long', summary: long }];
    }, join(home, 'state', 'pr-watch'));

    const result = await run(WAKE, [], { ...env, OMC_PR_WATCH_WAKE_MAX_MS: '20000' }, JSON.stringify({ session_id: 's1', cwd: proj }), 30_000);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('L: ');
    expect(result.stderr).not.toContain('y'.repeat(900));
    const record = readRecord('acme', 'app', 12, join(home, 'state', 'pr-watch'));
    expect(record?.pending).toEqual([]);
    expect(record?.delivered).toHaveLength(1);
  }, 40_000);

  it('the wake hook exits 0 at once without the switch, and at its limit with nothing pending', async () => {
    const off = await run(WAKE, [], { ...env, OMC_PR_WATCH: '' }, JSON.stringify({ session_id: 's1', cwd: proj }));
    expect(off.code).toBe(0);
    expect(off.ms).toBeLessThan(5_000);
    mutateRecord('acme', 'app', 12, (rec) => { rec.pending = []; }, join(home, 'state', 'pr-watch'));
    const idle = await run(WAKE, [], { ...env, OMC_PR_WATCH_WAKE_MAX_MS: '2000' }, JSON.stringify({ session_id: 's1', cwd: proj }));
    expect(idle.code).toBe(0);
  }, 40_000);

  it('a newer waiter of the same session replaces the older one, which exits 0', async () => {
    mutateRecord('acme', 'app', 12, (rec) => { rec.pending = []; }, join(home, 'state', 'pr-watch'));
    const older = run(WAKE, [], { ...env, OMC_PR_WATCH_WAKE_MAX_MS: '30000' }, JSON.stringify({ session_id: 's1', cwd: proj }), 40_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const newer = run(WAKE, [], { ...env, OMC_PR_WATCH_WAKE_MAX_MS: '4000' }, JSON.stringify({ session_id: 's1', cwd: proj }), 40_000);
    const [first, second] = await Promise.all([older, newer]);
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
  }, 60_000);
});
