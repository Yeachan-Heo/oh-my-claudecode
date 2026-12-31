import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The keyword detector as a process, for its work-refs notice. OMC_WORK_REFS=1 turns the notice on. A fake `claude` first on PATH
// answers `claude agents --json` and logs each call, so no real claude runs. POSIX only: the fake is a shell script.
const HOOK = join(import.meta.dirname, '..', '..', 'scripts', 'keyword-detector.mjs');
const ORIGIN = 'https://example.com/acme/shop.git';
const OTHER_ORIGIN = 'https://example.com/acme/other.git';
const SESSION_A = 'work-refs-a';
const SESSION_B = 'work-refs-b';
const SESSION_NAME = 'checkout-fix';

interface HookRun {
  status: number | null;
  stdout: string;
}

interface RunOptions {
  /** The value of OMC_WORK_REFS. Undefined leaves the variable unset. */
  workRefs?: string;
  /** The host pid of the session (OMC_SESSION_OWNER_PID). Defaults to this test process, which is alive. */
  owner?: number;
  /** The global state root (OMC_HOME). Defaults to the shared test root. */
  home?: string;
}

let base: string;
let home: string;
let bin: string;
let callLog: string;
let dirA: string;
let dirB: string;

function git(dir: string, args: string[]): void {
  execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
}

/** A repository with `origin`, and HEAD on `branch`. No commit is needed: the hook reads HEAD only. */
function repo(name: string, origin: string, branch = 'main'): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['remote', 'add', 'origin', origin]);
  git(dir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  return dir;
}

function writeFakeClaude(): void {
  const rows = join(base, 'agents.json');
  writeFileSync(rows, JSON.stringify([{ sessionId: SESSION_A, name: SESSION_NAME, cwd: dirA }]));
  const path = join(bin, 'claude');
  writeFileSync(path, `#!/bin/sh\necho call >> "${callLog}"\ncat "${rows}"\n`);
  chmodSync(path, 0o755);
}

function claudeCalls(): number {
  return existsSync(callLog) ? readFileSync(callLog, 'utf8').split('\n').filter(Boolean).length : 0;
}

function runHook(dir: string, session: string, prompt: string, options: RunOptions = {}): HookRun {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OMC_HOME: options.home ?? home,
    OMC_STATE_DIR: join(base, 'project-state'),
    OMC_JEV_LOG_DIR: join(base, 'jev'),
    OMC_AUTO_CHECKPOINT: '0',
    CLAUDE_CONFIG_DIR: join(base, 'claude-config'),
    OMC_SESSION_OWNER_PID: String(options.owner ?? process.pid),
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
  };
  delete env.OMC_WORK_REFS;
  delete env.OMC_TEAM_WORKER;
  delete env.OMC_SKIP_HOOKS;
  delete env.DISABLE_OMC;
  delete env.OMC_OFF_RECORD;
  if (options.workRefs !== undefined) env.OMC_WORK_REFS = options.workRefs;
  const result = spawnSync(process.execPath, [HOOK], {
    cwd: dir,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: session, cwd: dir, prompt }),
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout };
}

/** The systemMessage of the one JSON the hook printed; empty when there is none. */
function systemMessage(run: HookRun): string {
  return String(JSON.parse(run.stdout).systemMessage ?? '');
}

function recordOf(session: string, stateHome = home): { refs: Array<Record<string, unknown>>; notified: string[] } {
  return JSON.parse(readFileSync(join(stateHome, 'state', 'work-refs', `session-${session}.json`), 'utf8'));
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'omc-work-refs-hook-'));
  home = join(base, 'home');
  bin = join(base, 'bin');
  callLog = join(base, 'claude-calls.log');
  mkdirSync(bin, { recursive: true });
  dirA = repo('shop-a', ORIGIN);
  dirB = repo('shop-b', ORIGIN);
  writeFakeClaude();
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('keyword detector: work refs', () => {
  it('names the other session by its name and its directory when both work on the same issue', () => {
    const first = runHook(dirA, SESSION_A, 'fix issue #123', { workRefs: '1' });
    expect(first.status).toBe(0);
    expect(recordOf(SESSION_A).refs).toEqual([expect.objectContaining({ number: 123, repo: 'shop', intent: 'work', source: 'prompt' })]);

    const second = runHook(dirB, SESSION_B, 'work on issue 123', { workRefs: '1' });
    expect(second.status).toBe(0);
    expect(systemMessage(second)).toContain(`OMC: #123 is already being worked on in session "${SESSION_NAME}" (${dirA}). Nothing is blocked.`);
    expect(JSON.parse(second.stdout).decision).toBeUndefined();
    expect(claudeCalls()).toBeGreaterThan(0);
  });

  it('says that the other session only mentioned the number when it has no work intent', () => {
    expect(runHook(dirA, SESSION_A, 'what did we decide in #456?', { workRefs: '1' }).status).toBe(0);

    const second = runHook(dirB, SESSION_B, 'work on issue 456', { workRefs: '1' });
    const message = systemMessage(second);
    expect(message).toContain(`OMC: #456 also came up in session "${SESSION_NAME}" (${dirA}). Nothing is blocked.`);
    expect(message).not.toContain('being worked on');
  });

  it('gives no notice when both sessions only mention the number', () => {
    expect(runHook(dirA, SESSION_A, 'what about #789?', { workRefs: '1' }).status).toBe(0);

    const second = runHook(dirB, SESSION_B, 'what about #789?', { workRefs: '1' });
    expect(recordOf(SESSION_A).refs).toContainEqual(expect.objectContaining({ number: 789, intent: 'mention' }));
    expect(recordOf(SESSION_B).refs).toContainEqual(expect.objectContaining({ number: 789, intent: 'mention' }));
    expect(systemMessage(second)).toBe('');
  });

  it('gives the same notice once: the same command again in the same session is silent', () => {
    expect(recordOf(SESSION_B).notified.length).toBeGreaterThan(0);
    const again = runHook(dirB, SESSION_B, 'work on issue 123', { workRefs: '1' });
    expect(systemMessage(again)).toBe('');
  });

  it('gives no notice for a session whose process has ended', () => {
    const ended = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
    expect(typeof ended.pid).toBe('number');
    expect(runHook(dirA, 'work-refs-ended', 'fix issue #321', { workRefs: '1', owner: ended.pid }).status).toBe(0);
    expect(recordOf('work-refs-ended').refs).toContainEqual(expect.objectContaining({ number: 321, intent: 'work' }));

    const second = runHook(dirB, SESSION_B, 'work on issue 321', { workRefs: '1' });
    expect(systemMessage(second)).toBe('');
  });

  it('uses the first 8 characters of the session id when the host does not list the session', () => {
    const dirC = repo('shop-c', ORIGIN);
    expect(runHook(dirC, 'work-refs-c', 'fix issue #900', { workRefs: '1' }).status).toBe(0);

    const second = runHook(dirB, SESSION_B, 'work on issue 900', { workRefs: '1' });
    expect(systemMessage(second)).toContain(`OMC: #900 is already being worked on in session "work-ref" (${dirC}). Nothing is blocked.`);
  });

  it('records nothing and prints the same output while OMC_WORK_REFS is unset, 0 or true', () => {
    const outputs = [undefined, '0', 'true'].map((value, index) => {
      const offHome = join(base, `home-off-${index}`);
      const before = claudeCalls();
      const run = runHook(dirA, 'work-refs-off', 'fix issue #654', { workRefs: value, home: offHome });
      expect(run.status).toBe(0);
      expect(existsSync(join(offHome, 'state', 'work-refs'))).toBe(false);
      expect(claudeCalls()).toBe(before);
      expect(systemMessage(run)).toBe('');
      return run.stdout;
    });
    expect(outputs[1]).toBe(outputs[0]);
    expect(outputs[2]).toBe(outputs[0]);
  });

  it('keeps the prompt going when the work-refs folder cannot be used', () => {
    const blocked = join(base, 'home-file');
    mkdirSync(join(blocked, 'state'), { recursive: true });
    writeFileSync(join(blocked, 'state', 'work-refs'), 'not a folder');

    const run = runHook(dirA, 'work-refs-file', 'fix issue #777', { workRefs: '1', home: blocked });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout).continue).toBe(true);
    expect(systemMessage(run)).toBe('');
  });

  it('records the number of the checked-out branch for a session whose prompt names none', () => {
    const branchDir = repo('branch-shop', OTHER_ORIGIN, 'fix/123-login');
    expect(runHook(branchDir, 'work-refs-branch', 'hello', { workRefs: '1' }).status).toBe(0);

    expect(recordOf('work-refs-branch').refs).toEqual([expect.objectContaining({ number: 123, repo: 'other', intent: 'work', source: 'branch' })]);
  });
});
