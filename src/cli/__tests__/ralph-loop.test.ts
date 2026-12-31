import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { constants as osConstants, tmpdir } from 'os';
import { join } from 'path';
import { Command } from 'commander';
import { AFK_INCLUDE_USER_SETTINGS_ENV } from '../../hooks/session-end/spawn-next.js';
import { getSessionStateDir } from '../../lib/worktree-paths.js';
import { getPrdPath, type PRD } from '../../hooks/ralph/prd.js';
import { isProcessAlive } from '../../platform/process-utils.js';
import { feedbackApprovalCode, hardBudgetRefusal, loopGateCommands, prepareRalphSkill, ralphAfkArgv, ralphCommand, RALPH_AFK_FEEDBACK_ENV } from '../commands/ralph.js';
import { carryLoopState, claudeCmdInvocation, parseReviewVerdict, parseSessionTimeoutMs, ralphLoopCommand, type RalphLoopDeps } from '../commands/ralph-loop.js';

type SessionCall = {
  role: 'worker' | 'reviewer';
  args: string[];
  sid: string | null;
  prompt: string;
  prdAtStart: string | null;
  cwd: string;
};

const tempRoots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-ralph-loop-'));
  tempRoots.push(dir);
  return dir;
}

/**
 * Stand-in for the claude binary. Every call appends its role, argv, session
 * env and prompt to FAKE_CLAUDE_LOG. `body` sets `out` (stdout) and `code`
 * (exit code) for the call; `n` is the call's 1-based number among calls of
 * its role, and `prdPath` is the PRD of the call's own session.
 */
function writeFakeClaude(dir: string, body: string): string {
  const bin = join(dir, 'fake-claude');
  writeFileSync(bin, String.raw`#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const role = args.includes('--tools') ? 'reviewer' : 'worker';
const sid = process.env.OMC_SESSION_ID ?? null;
const prompt = args[args.indexOf('-p') + 1];
const prdPath = path.join(process.cwd(), '.omc', 'state', 'sessions', sid ?? 'none', 'prd.json');
const prdAtStart = fs.existsSync(prdPath) ? fs.readFileSync(prdPath, 'utf8') : null;
const log = process.env.FAKE_CLAUDE_LOG;
fs.appendFileSync(log, JSON.stringify({ role, args, sid, prompt, prdAtStart, cwd: process.cwd() }) + '\n');
const n = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((call) => call.role === role).length;
let out = '';
let code = 0;
${body}
process.stdout.write(out);
process.exitCode = code;
`, 'utf8');
  chmodSync(bin, 0o755);
  return bin;
}

const PRD_WRITER = String.raw`if (role === 'worker' && n === 1) {
  fs.mkdirSync(path.dirname(prdPath), { recursive: true });
  fs.writeFileSync(prdPath, JSON.stringify({ project: 'p', branchName: 'b', description: 'd', userStories: [{ id: 'US-001', title: 'Add tests', description: 'd', acceptanceCriteria: ['tests exist'], priority: 1, passes: false }] }));
}
`;

const REVISE_THEN_SHIP = String.raw`if (role === 'reviewer') { out = n === 1 ? 'VERDICT: REVISE\n- brak testu\n' : 'VERDICT: SHIP\n'; }
`;

const ALWAYS_SHIP = String.raw`if (role === 'reviewer') { out = 'VERDICT: SHIP\n'; }
`;

/** A PRD with one unfinished story and the given feedback commands. */
function prdWithFeedback(feedbackCommands: string[]): string {
  return JSON.stringify({ project: 'p', branchName: 'b', description: 'd', userStories: [{ id: 'US-001', title: 'Add tests', description: 'd', acceptanceCriteria: ['tests exist'], priority: 1, passes: false }], feedbackCommands });
}

/** A PRD with one completed story and the given feedback commands: the closeout gate applies to it. */
function completePrd(feedbackCommands: string[]): string {
  return JSON.stringify({ project: 'p', branchName: 'b', description: 'd', userStories: [{ id: 'US-001', title: 'Add tests', description: 'd', acceptanceCriteria: ['tests exist'], priority: 1, passes: true, architectVerified: true }], feedbackCommands });
}

/** The PRD the loop reads before its first session in the stubbed gate: its criteria reach the reviewer. */
function gatePrd(): PRD {
  return JSON.parse(prdWithFeedback([])) as PRD;
}

function readCalls(logPath: string): SessionCall[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SessionCall);
}

function splitCalls(logPath: string): { workers: SessionCall[]; reviewers: SessionCall[] } {
  const all = readCalls(logPath);
  return {
    workers: all.filter((call) => call.role === 'worker'),
    reviewers: all.filter((call) => call.role === 'reviewer'),
  };
}

function argOf(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  expect(index, flag).toBeGreaterThanOrEqual(0);
  return args[index + 1];
}

/** Forces process.stdin.isTTY for the duration of a test; returns the restore function. */
function stdinIsTty(value: boolean): () => void {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
  return () => {
    if (previous) Object.defineProperty(process.stdin, 'isTTY', previous);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  };
}

/**
 * A fake worker that starts a grandchild in the session's process group, writes the grandchild's pid to
 * FAKE_GRANDCHILD_PID_FILE, and then busy-waits for `ms` milliseconds. The grandchild exits on its own after 20 s.
 */
function grandchildWorker(ms: number): string {
  return String.raw`if (role === 'worker') {
  const grandchild = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.FAKE_GRANDCHILD_PID_FILE, String(grandchild.pid));
  const started = Date.now();
  while (Date.now() - started < ${ms}) { /* busy */ }
}
`;
}

/** Whether a pid still names a running process; an exited process that is not reaped yet (a zombie) counts as gone. */
function processRunning(pid: number): boolean {
  if (!isProcessAlive(pid)) return false;
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    // No /proc outside Linux. On Linux the process was reaped after the check above.
    return process.platform !== 'linux';
  }
}

/** Asserts that the process is gone, allowing a moment for the kill to land and for init to reap it. */
async function expectDead(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 50 && processRunning(pid); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(processRunning(pid), `process ${pid} is still running`).toBe(false);
}

/** Polls until the condition holds; the assertion fails after about 10 s. */
async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(condition()).toBe(true);
}

const verify = vi.fn((_sessionId: string, _directory: string, _commands: string[]) => 0);

function deps(): RalphLoopDeps {
  return {
    workerArgv: (task, sessionId) => ralphAfkArgv(task, [], sessionId),
    prepareSkill: prepareRalphSkill,
    hardBudgetRefusal,
    gateCommands: () => ({ commands: ['npm test'], prd: gatePrd() }),
    verify,
    feedbackEnv: RALPH_AFK_FEEDBACK_ENV,
  };
}

/** Runs the loop command; the fake claude binary is injected unless the test names its own with --claude. */
async function runLoop(args: string[], loopDeps: RalphLoopDeps = deps()): Promise<void> {
  const program = new Command();
  program.exitOverride();
  ralphLoopCommand(program.command('ralph'), loopDeps);
  const claude = args.includes('--claude') ? [] : ['--claude', join(bin, 'fake-claude')];
  await program.parseAsync(['ralph', 'loop', ...args, ...claude], { from: 'user' });
}

let previousCwd: string;
let previousConfigDir: string | undefined;
let bin: string;
let project: string;
let logPath: string;

function approvalCodeFrom(output: string): string {
  const match = /approval code:\s*([0-9a-f]{12})\b/i.exec(output);
  if (!match) throw new Error(`no approval code in output:\n${output}`);
  return match[1];
}

async function captureRun(run: () => Promise<void>): Promise<string> {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await run();
    return [...logSpy.mock.calls, ...errorSpy.mock.calls].map((args) => args.join(' ')).join('\n');
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

beforeEach(() => {
  previousCwd = process.cwd();
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = tempDir();
  bin = tempDir();
  project = tempDir();
  // A non-git directory keeps its OMC state in a shared fallback root; a repository keeps it in <project>/.omc, where the fake claude looks.
  expect(spawnSync('git', ['init', '-q'], { cwd: project }).status).toBe(0);
  logPath = join(bin, 'claude-calls.jsonl');
  process.env.FAKE_CLAUDE_LOG = logPath;
  verify.mockReset();
  verify.mockImplementation(() => 0);
  process.chdir(project);
  vi.stubEnv(AFK_INCLUDE_USER_SETTINGS_ENV, '0');
});

afterEach(() => {
  process.chdir(previousCwd);
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.FAKE_CLAUDE_LOG;
  delete process.env.OMC_RALPH_LOOP;
  delete process.env.OMC_RALPH_WORKER_MODEL;
  process.exitCode = undefined;
  vi.unstubAllEnvs();
});

function onlyLoopDir(): string {
  const root = join(project, '.omc', 'ralph-loop');
  const [loopId] = readdirSync(root);
  return join(root, loopId);
}

describe('omc ralph loop', () => {
  it('runs a worker and a reviewer per iteration in fresh sessions and ends on a SHIP the gate verifies', async () => {
    writeFakeClaude(bin, PRD_WRITER + REVISE_THEN_SHIP);
    await runLoop(['add tests to the CLI helpers', '--yes']);

    expect(process.exitCode).toBe(0);
    const { workers, reviewers } = splitCalls(logPath);
    expect(workers).toHaveLength(2);
    expect(reviewers).toHaveLength(2);
    // Each session gets its own id, and OMC_SESSION_ID matches --session-id.
    expect(new Set(workers.map((call) => call.sid)).size).toBe(2);
    for (const call of workers) expect(call.sid).toBe(argOf(call.args, '--session-id'));
    // The PRD of iteration 1 is in iteration 2's session directory before its worker starts.
    expect(workers[0].prdAtStart).toBeNull();
    expect(workers[1].prdAtStart).toContain('US-001');
    expect(workers[1].prompt).toContain('brak testu');
    expect(reviewers[0].prompt).toContain('tests exist');
    // The gate runs once, for the iteration that said SHIP.
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0][0]).toBe(workers[1].sid);
    expect(verify.mock.calls[0][1]).toBe(process.cwd());

    const loopDir = onlyLoopDir();
    expect(readFileSync(join(loopDir, 'task.md'), 'utf8')).toContain('add tests to the CLI helpers');
    expect(JSON.parse(readFileSync(join(loopDir, 'state.json'), 'utf8')).iterations).toEqual(workers.map((call) => call.sid));
    expect(readFileSync(join(loopDir, 'review-result.txt'), 'utf8')).toContain('VERDICT: SHIP');
  }, 20_000);

  it('refuses a SHIP that omc ralph verify does not pass and keeps the loop going with the gate report', async () => {
    writeFakeClaude(bin, PRD_WRITER + ALWAYS_SHIP);
    verify
      .mockImplementationOnce(() => {
        console.log('ralph verify: new failures since baseline: npm test');
        return 1;
      })
      .mockImplementationOnce(() => 0);
    await runLoop(['add tests', '--yes']);

    expect(process.exitCode).toBe(0);
    const { workers } = splitCalls(logPath);
    expect(workers).toHaveLength(2);
    expect(workers[1].prompt).toContain('new failures');
    expect(verify).toHaveBeenCalledTimes(2);
  }, 20_000);

  it('stops with exit 2 when the worker writes RALPH-BLOCKED.md, without another iteration', async () => {
    writeFakeClaude(bin, String.raw`if (role === 'worker') {
  const root = path.join(process.cwd(), '.omc', 'ralph-loop');
  fs.writeFileSync(path.join(root, fs.readdirSync(root)[0], 'RALPH-BLOCKED.md'), 'needs a human decision\n');
}
`);
    await runLoop(['add tests', '--yes']);

    expect(process.exitCode).toBe(2);
    const { workers, reviewers } = splitCalls(logPath);
    expect(workers).toHaveLength(1);
    expect(reviewers).toHaveLength(0);
    expect(verify).not.toHaveBeenCalled();
  }, 20_000);

  it('exits 1 at the iteration limit after 3 iterations (6 sessions) and caps the notes handed to the worker', async () => {
    writeFakeClaude(bin, String.raw`if (role === 'reviewer') { out = 'VERDICT: REVISE\n' + 'x'.repeat(5000) + '\n'; }
`);
    await runLoop(['add tests', '--yes', '--max-iterations', '3']);

    expect(process.exitCode).toBe(1);
    const { workers, reviewers } = splitCalls(logPath);
    expect(workers).toHaveLength(3);
    expect(reviewers).toHaveLength(3);
    expect(verify).not.toHaveBeenCalled();
    // Notes are capped at 2 KB; the rest of the worker prompt is short.
    expect(workers[2].prompt).toContain('xxxxxxxx');
    expect(Buffer.byteLength(workers[2].prompt, 'utf8')).toBeLessThan(2600);
  }, 20_000);

  it('refuses without a TTY and without --yes, names the session count, and starts nothing', async () => {
    writeFakeClaude(bin, ALWAYS_SHIP);
    const restoreTty = stdinIsTty(false);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runLoop(['add tests']);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join('\n')).toContain('up to 20 claude sessions');
    } finally {
      restoreTty();
      errorSpy.mockRestore();
    }
    expect(existsSync(logPath)).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  }, 20_000);

  it('gives the reviewer read-only tools and the chosen models to each session', async () => {
    writeFakeClaude(bin, ALWAYS_SHIP);
    await runLoop(['add tests', '--yes', '--max-iterations', '1', '--worker-model', 'worker-model', '--reviewer-model', 'reviewer-model']);

    expect(process.exitCode).toBe(0);
    const { workers, reviewers } = splitCalls(logPath);
    const reviewer = reviewers[0];
    expect(argOf(reviewer.args, '--tools')).toBe('Read,Glob,Grep,Bash');
    expect(argOf(reviewer.args, '--disallowedTools').split(',')).toEqual(expect.arrayContaining(['Write', 'Edit', 'NotebookEdit', 'mcp__*']));
    const allowed = argOf(reviewer.args, '--allowedTools').split(',');
    expect(allowed).not.toContain('Write');
    expect(allowed).not.toContain('Edit');
    expect(argOf(reviewer.args, '--setting-sources')).toBe('project,local');
    expect(argOf(reviewer.args, '--model')).toBe('reviewer-model');
    expect(workers[0].args).not.toContain('--tools');
    expect(argOf(workers[0].args, '--model')).toBe('worker-model');
  }, 20_000);

  it('refuses a hard budget without user settings before any session starts', async () => {
    writeFakeClaude(bin, ALWAYS_SHIP);
    vi.stubEnv('OMC_BUDGET_ENFORCE', 'hard');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runLoop(['add tests', '--yes', '--max-iterations', '1']);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join('\n')).toContain('OMC_AFK_INCLUDE_USER_SETTINGS=1');
    } finally {
      errorSpy.mockRestore();
    }
    expect(existsSync(logPath)).toBe(false);
    expect(existsSync(join(project, '.omc', 'ralph-loop'))).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  }, 20_000);

  it('starts with a hard budget when user settings are opted in, and gives the reviewer the user source too', async () => {
    writeFakeClaude(bin, ALWAYS_SHIP);
    vi.stubEnv('OMC_BUDGET_ENFORCE', 'hard');
    vi.stubEnv(AFK_INCLUDE_USER_SETTINGS_ENV, '1');
    await runLoop(['add tests', '--yes', '--max-iterations', '1']);

    expect(process.exitCode).toBe(0);
    const { workers, reviewers } = splitCalls(logPath);
    expect(workers).toHaveLength(1);
    expect(reviewers).toHaveLength(1);
    expect(argOf(reviewers[0].args, '--setting-sources')).toBe('user,project,local');
  }, 20_000);

  it('takes the worker model from OMC_RALPH_WORKER_MODEL when the flag is absent', async () => {
    writeFakeClaude(bin, ALWAYS_SHIP);
    process.env.OMC_RALPH_WORKER_MODEL = 'env-worker-model';
    await runLoop(['add tests', '--yes', '--max-iterations', '1']);

    const { workers } = splitCalls(logPath);
    expect(argOf(workers[0].args, '--model')).toBe('env-worker-model');
  }, 20_000);

  it('exits 1 with the reason when the claude binary cannot be started', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runLoop(['add tests', '--yes', '--max-iterations', '1', '--claude', join(bin, 'missing-claude')]);
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join('\n')).toContain('could not start');
    } finally {
      errorSpy.mockRestore();
    }
    expect(verify).not.toHaveBeenCalled();
  });

  it.each(['0', '21', '1.5'])('refuses --max-iterations %s before starting anything', async (value) => {
    writeFakeClaude(bin, ALWAYS_SHIP);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runLoop(['add tests', '--yes', '--max-iterations', value]);
      expect(process.exitCode).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }
    expect(existsSync(logPath)).toBe(false);
  });

  it('copies the PRD and the verify baseline forward and never overwrites a file the next session already has', () => {
    const fromId = randomUUID();
    const toId = randomUUID();
    const fromDir = getSessionStateDir(fromId, project);
    const toDir = getSessionStateDir(toId, project);
    mkdirSync(fromDir, { recursive: true });
    writeFileSync(join(fromDir, 'prd.json'), 'from-prd');
    writeFileSync(join(fromDir, 'feedback-baseline.json'), 'from-baseline');

    carryLoopState(project, fromId, toId);
    expect(readFileSync(join(toDir, 'prd.json'), 'utf8')).toBe('from-prd');
    expect(readFileSync(join(toDir, 'feedback-baseline.json'), 'utf8')).toBe('from-baseline');

    writeFileSync(join(fromDir, 'prd.json'), 'newer-prd');
    carryLoopState(project, fromId, toId);
    expect(readFileSync(join(toDir, 'prd.json'), 'utf8')).toBe('from-prd');
    expect(readdirSync(toDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('runs the SHIP gate with the commands the PRD held before the loop, not the ones a worker wrote into its session PRD', async () => {
    const trustedMarker = join(bin, 'trusted-ran');
    const workerMarker = join(bin, 'worker-ran');
    writeFileSync(getPrdPath(project), prdWithFeedback([`touch ${trustedMarker}`]));
    writeFakeClaude(bin, `if (role === 'worker' && n === 1) {
  fs.mkdirSync(path.dirname(prdPath), { recursive: true });
  fs.writeFileSync(prdPath, ${JSON.stringify(prdWithFeedback([`touch ${workerMarker}`]))});
}
` + ALWAYS_SHIP);
    const program = new Command();
    program.exitOverride();
    process.env.OMC_RALPH_LOOP = '1';
    ralphCommand(program);
    await program.parseAsync(['ralph', 'loop', 'add tests', '--yes', '--max-iterations', '1', '--approve', feedbackApprovalCode([`touch ${trustedMarker}`], project), '--claude', join(bin, 'fake-claude')], { from: 'user' });

    expect(process.exitCode).toBe(0);
    expect(existsSync(trustedMarker)).toBe(true);
    expect(existsSync(workerMarker)).toBe(false);
  }, 20_000);

  it('refuses to start when the PRD holds no gate commands, and never falls back to package scripts', async () => {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ scripts: { test: 'echo ok', build: 'echo ok' } }));
    writeFakeClaude(bin, PRD_WRITER + ALWAYS_SHIP);
    const program = new Command();
    program.exitOverride();
    process.env.OMC_RALPH_LOOP = '1';
    ralphCommand(program);
    await program.parseAsync(['ralph', 'loop', 'add tests', '--yes', '--max-iterations', '1', '--claude', join(bin, 'fake-claude')], { from: 'user' });

    expect(process.exitCode).toBe(1);
    expect(readCalls(logPath)).toEqual([]);
  }, 20_000);

  it('refuses to start on a malformed PRD before any session runs', async () => {
    writeFileSync(getPrdPath(project), '{ "userStories": [');
    writeFakeClaude(bin, ALWAYS_SHIP);
    const program = new Command();
    program.exitOverride();
    process.env.OMC_RALPH_LOOP = '1';
    ralphCommand(program);
    await program.parseAsync(['ralph', 'loop', 'add tests', '--yes', '--max-iterations', '1', '--claude', join(bin, 'fake-claude')], { from: 'user' });

    expect(process.exitCode).toBe(1);
    expect(readCalls(logPath)).toEqual([]);
  }, 20_000);

  it('hands the gate commands read before the loop to omc ralph verify', async () => {
    writeFakeClaude(bin, PRD_WRITER + ALWAYS_SHIP);
    await runLoop(['add tests', '--yes', '--max-iterations', '1'], { ...deps(), gateCommands: () => ({ commands: ['npm run lint'], prd: null }) });

    expect(process.exitCode).toBe(0);
    expect(verify).toHaveBeenCalledWith(expect.any(String), expect.any(String), ['npm run lint']);
  }, 20_000);

  it('refuses with exit 1 and no session when reading the gate commands throws', async () => {
    writeFakeClaude(bin, PRD_WRITER + ALWAYS_SHIP);
    await runLoop(['add tests', '--yes'], {
      ...deps(),
      gateCommands: () => {
        throw new Error('EACCES: permission denied, open prd.json');
      },
    });

    expect(process.exitCode).toBe(1);
    expect(readCalls(logPath)).toEqual([]);
  });

  it('ends a worker session that outlives OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS with exit 1, kills its grandchild and starts no reviewer', async () => {
    const grandchildPidFile = join(bin, 'grandchild.pid');
    writeFakeClaude(bin, grandchildWorker(10_000) + ALWAYS_SHIP);
    vi.stubEnv('FAKE_GRANDCHILD_PID_FILE', grandchildPidFile);
    vi.stubEnv('OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS', '1');
    await runLoop(['add tests', '--yes', '--max-iterations', '1']);

    expect(process.exitCode).toBe(1);
    expect(splitCalls(logPath).reviewers).toHaveLength(0);
    expect(existsSync(grandchildPidFile), 'the worker started its grandchild').toBe(true);
    await expectDead(Number(readFileSync(grandchildPidFile, 'utf8')));
  }, 30_000);

  it('parses the session timeout: unset is 7200 s, 0 is no limit, and anything else must be a whole number of seconds', () => {
    expect(parseSessionTimeoutMs(undefined)).toBe(7_200_000);
    expect(parseSessionTimeoutMs('  ')).toBe(7_200_000);
    expect(parseSessionTimeoutMs('0')).toBeUndefined();
    expect(parseSessionTimeoutMs('1')).toBe(1_000);
    expect(parseSessionTimeoutMs('2147483')).toBe(2_147_483_000);
    expect(parseSessionTimeoutMs('2147484')).toBeNull();
    expect(parseSessionTimeoutMs('abc')).toBeNull();
    expect(parseSessionTimeoutMs('1.5')).toBeNull();
    expect(parseSessionTimeoutMs('-1')).toBeNull();
  });

  it('accepts 0 as no session limit and runs a normal session', async () => {
    writeFakeClaude(bin, PRD_WRITER + ALWAYS_SHIP);
    vi.stubEnv('OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS', '0');
    await runLoop(['add tests', '--yes', '--max-iterations', '1']);

    expect(process.exitCode).toBe(0);
    expect(splitCalls(logPath).reviewers).toHaveLength(1);
  }, 20_000);

  it('refuses a session timeout that is not a whole number of seconds, with exit 1 and no session', async () => {
    writeFakeClaude(bin, PRD_WRITER + ALWAYS_SHIP);
    vi.stubEnv('OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS', 'abc');
    await runLoop(['add tests', '--yes', '--max-iterations', '1']);

    expect(process.exitCode).toBe(1);
    expect(readCalls(logPath)).toEqual([]);
  });

  it('ends the session tree when SIGTERM reaches the loop, exits 143 and leaves no child alive', async () => {
    const grandchildPidFile = join(bin, 'grandchild.pid');
    writeFakeClaude(bin, grandchildWorker(10_000) + ALWAYS_SHIP);
    vi.stubEnv('FAKE_GRANDCHILD_PID_FILE', grandchildPidFile);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      const loop = runLoop(['add tests', '--yes', '--max-iterations', '1']);
      await waitUntil(() => existsSync(grandchildPidFile));
      // Delivered in-process: a real SIGTERM would also reach the test runner.
      process.emit('SIGTERM', 'SIGTERM');
      await loop;

      expect(exit).toHaveBeenCalledWith(128 + osConstants.signals.SIGTERM);
    } finally {
      exit.mockRestore();
    }
    await expectDead(Number(readFileSync(grandchildPidFile, 'utf8')));
  }, 30_000);

  it('removes its signal handlers when a session ends', async () => {
    const counts = (): number[] => ['SIGHUP', 'SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal));
    const before = counts();
    writeFakeClaude(bin, PRD_WRITER + ALWAYS_SHIP);
    await runLoop(['add tests', '--yes', '--max-iterations', '1']);

    expect(process.exitCode).toBe(0);
    expect(counts()).toEqual(before);
  }, 20_000);

  /** Runs the loop with the real `omc ralph verify` gate: the project PRD supplies the gate commands and the reviewer's criteria. */
  async function runLoopWithRealGate(args: string[]): Promise<void> {
    const program = new Command();
    program.exitOverride();
    process.env.OMC_RALPH_LOOP = '1';
    ralphCommand(program);
    await program.parseAsync(['ralph', 'loop', ...args, '--claude', join(bin, 'fake-claude')], { from: 'user' });
  }

  it('refuses a SHIP when a PRD gate command exits non-zero, with no session baseline', async () => {
    writeFileSync(getPrdPath(project), prdWithFeedback(['exit 1']));
    writeFakeClaude(bin, ALWAYS_SHIP);
    await runLoopWithRealGate(['add tests', '--yes', '--max-iterations', '1', '--approve', feedbackApprovalCode(['exit 1'], project)]);

    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(onlyLoopDir(), 'review-feedback.txt'), 'utf8')).toContain('SHIP refused: omc ralph verify exited 1');
  }, 20_000);

  it('ships a PRD whose stories all pass, without a closeout record the worker cannot write', async () => {
    writeFileSync(getPrdPath(project), completePrd(['exit 0']));
    writeFakeClaude(bin, ALWAYS_SHIP);
    await runLoopWithRealGate(['add tests', '--yes', '--max-iterations', '1', '--approve', feedbackApprovalCode(['exit 0'], project)]);

    expect(process.exitCode).toBe(0);
  }, 20_000);

  it('gives the reviewer the acceptance criteria the PRD held before the loop, not the ones a worker wrote', async () => {
    writeFileSync(getPrdPath(project), prdWithFeedback(['exit 0']));
    const weakened = JSON.stringify({ project: 'p', branchName: 'b', description: 'd', userStories: [{ id: 'US-001', title: 'Add tests', description: 'd', acceptanceCriteria: ['anything passes'], priority: 1, passes: false }] });
    writeFakeClaude(bin, `if (role === 'worker' && n === 1) {
  fs.mkdirSync(path.dirname(prdPath), { recursive: true });
  fs.writeFileSync(prdPath, ${JSON.stringify(weakened)});
}
` + ALWAYS_SHIP);
    await runLoopWithRealGate(['add tests', '--yes', '--max-iterations', '1', '--approve', feedbackApprovalCode(['exit 0'], project)]);

    const { reviewers } = splitCalls(logPath);
    expect(reviewers[0].prompt).toContain('tests exist');
    expect(reviewers[0].prompt).not.toContain('anything passes');
  }, 20_000);

  it.each([
    ['with --yes', ['--yes']],
    ['without --yes', []],
  ])('refuses unapproved PRD feedbackCommands %s, prints them and how to approve, and starts no session', async (_label, confirmArgs) => {
    writeFileSync(getPrdPath(project), prdWithFeedback(['node --version']));
    writeFakeClaude(bin, ALWAYS_SHIP);
    process.exitCode = undefined;

    const output = await captureRun(() => runLoopWithRealGate(['add tests', '--max-iterations', '1', ...confirmArgs]));

    expect(process.exitCode).toBe(1);
    expect(readCalls(logPath)).toEqual([]);
    expect(output).toContain('node --version');
    expect(output).toContain(getPrdPath(project));
    expect(approvalCodeFrom(output)).toMatch(/^[0-9a-f]{12}$/i);
    expect(output).toMatch(/run the same omc ralph loop command again with --approve [0-9a-f]{12}/i);
  }, 20_000);

  it('runs the loop once the PRD feedbackCommands are approved, and refuses them again when the list changes', async () => {
    writeFileSync(getPrdPath(project), prdWithFeedback(['exit 0']));
    writeFakeClaude(bin, ALWAYS_SHIP);
    process.exitCode = undefined;

    const refused = await captureRun(() => runLoopWithRealGate(['add tests', '--yes', '--max-iterations', '1']));
    expect(process.exitCode).toBe(1);
    expect(readCalls(logPath)).toEqual([]);
    const code = approvalCodeFrom(refused);

    process.exitCode = undefined;
    await captureRun(() => runLoopWithRealGate(['add tests', '--yes', '--max-iterations', '1', '--approve', code]));
    expect(process.exitCode).toBe(0);
    expect(splitCalls(logPath).workers).toHaveLength(1);
    expect(splitCalls(logPath).reviewers).toHaveLength(1);

    rmSync(logPath, { force: true });
    writeFileSync(getPrdPath(project), prdWithFeedback(['exit 0', 'node --version']));
    process.exitCode = undefined;
    const changed = await captureRun(() => runLoopWithRealGate(['add tests', '--yes', '--max-iterations', '1']));
    expect(process.exitCode).toBe(1);
    expect(readCalls(logPath)).toEqual([]);
    expect(changed).toContain('exit 0');
    expect(changed).toContain('node --version');
    expect(changed).toContain('changed since they were approved');
    expect(approvalCodeFrom(changed)).not.toBe(code);
  }, 30_000);

  it('refuses a PRD whose feedbackCommands the gate would not run, instead of dropping them', () => {
    writeFileSync(getPrdPath(project), prdWithFeedback(['npm test', 'npm run build && npm run lint']));
    const gate = loopGateCommands(project);

    expect(gate.error).toContain('npm run build && npm run lint');
    expect(gate.commands).toEqual([]);
  });

  it('refuses to start when OMC_RALPH_VERIFY_TIMEOUT_SECONDS is not a positive number of seconds', () => {
    writeFileSync(getPrdPath(project), prdWithFeedback(['exit 0']));
    vi.stubEnv('OMC_RALPH_VERIFY_TIMEOUT_SECONDS', '0');

    expect(loopGateCommands(project).error).toContain('OMC_RALPH_VERIFY_TIMEOUT_SECONDS');
  });

  it('runs claude on Windows through cmd.exe with the prompt on stdin', () => {
    expect(claudeCmdInvocation(['-p', 'do the work', '--session-id', 'abc'])).toEqual({
      file: 'cmd.exe',
      args: ['/d', '/s', '/c', '"claude -p --session-id abc"'],
      input: 'do the work',
    });
  });

  it('reads a VERDICT line the reviewer wrapped in markdown', () => {
    expect(parseReviewVerdict('looks right\n`VERDICT: SHIP`')).toEqual({ verdict: 'SHIP', notes: 'looks right' });
    expect(parseReviewVerdict('- brak testu\n**VERDICT: REVISE**')).toEqual({ verdict: 'REVISE', notes: '- brak testu' });
  });

  it('reads the reviewer verdict from the VERDICT line and treats a missing line as REVISE', () => {
    expect(parseReviewVerdict('VERDICT: REVISE\n- brak testu\n')).toEqual({ verdict: 'REVISE', notes: '- brak testu' });
    expect(parseReviewVerdict('looks right\nVERDICT: SHIP')).toEqual({ verdict: 'SHIP', notes: 'looks right' });
    expect(parseReviewVerdict('VERDICT: SHIP please').verdict).toBe('REVISE');
    const missing = parseReviewVerdict('looks fine to me');
    expect(missing.verdict).toBe('REVISE');
    expect(missing.notes).toContain('no VERDICT line');
  });

  it('registers the loop subcommand only behind OMC_RALPH_LOOP=1', () => {
    const subcommands = (): string[] => {
      const program = new Command();
      ralphCommand(program);
      return program.commands.find((command) => command.name() === 'ralph')?.commands.map((command) => command.name()) ?? [];
    };
    expect(subcommands()).not.toContain('loop');
    process.env.OMC_RALPH_LOOP = '1';
    expect(subcommands()).toContain('loop');
  });
});
