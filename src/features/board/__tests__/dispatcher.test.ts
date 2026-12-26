import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { parseMaxUsd, runBoardDispatcher, type BoardRunOptions } from '../dispatcher.js';
import { openBoard } from '../store.js';

const DEFAULT_RENEW_MS = 60_000;

let dir: string;
let tasksDir: string;
let log: string;
let bin: string;
let printed: string[];
let warned: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'board-dispatch-'));
  // HOME and the state dir point into the temporary repository, so no real user state is read or written.
  vi.stubEnv('HOME', dir);
  vi.stubEnv('USERPROFILE', dir);
  vi.stubEnv('OMC_STATE_DIR', '');
  vi.stubEnv('OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS', '');
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe', windowsHide: true });
  tasksDir = join(getOmcRoot(dir), 'state', 'board', 'tasks');
  log = join(dir, 'calls.log');
  vi.stubEnv('FAKE_CLAUDE_LOG', log);
  vi.stubEnv('FAKE_TASKS_DIR', tasksDir);
  printed = [];
  warned = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

interface Call {
  prompt: string;
  args: string[];
  sid: string | null;
  feedback: string | null;
}

/**
 * Stand-in for the claude binary. Every call appends its prompt, argv and session env to FAKE_CLAUDE_LOG.
 * `body` may set `out` (stdout, JSON by default with a cost of 0.01) and `code` (exit code). `n` is the call's 1-based number.
 */
function writeFakeClaude(body: string): void {
  bin = join(dir, 'fake-claude');
  writeFileSync(bin, String.raw`#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const prompt = args[args.indexOf('-p') + 1];
fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ prompt, args, sid: process.env.OMC_SESSION_ID ?? null, feedback: process.env.OMC_RALPH_AFK_FEEDBACK ?? null }) + '\n');
const n = fs.readFileSync(process.env.FAKE_CLAUDE_LOG, 'utf8').split('\n').filter(Boolean).length;
let out = '{"type":"result","total_cost_usd":0.01}';
let code = 0;
${body}
process.stdout.write(out);
process.exitCode = code;
`, 'utf8');
  chmodSync(bin, 0o755);
}

function calls(): Call[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Call);
}

function runWith(overrides: Partial<BoardRunOptions> = {}): Promise<number> {
  return runBoardDispatcher({
    cwd: dir,
    maxUsd: 1,
    yes: true,
    interactive: true,
    confirm: async () => true,
    bin,
    renewEveryMs: DEFAULT_RENEW_MS,
    print: (line) => printed.push(line),
    warn: (line) => warned.push(line),
    ...overrides,
  });
}

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function budgetOf(call: Call): string | undefined {
  return call.args[call.args.indexOf('--max-budget-usd') + 1];
}

describe('omc board run', () => {
  it('runs three tasks in dependency order', async () => {
    writeFakeClaude('');
    const board = openBoard(dir);
    await board.addTask({ subject: 'first', description: '' });
    await board.addTask({ subject: 'second', description: '', depends_on: ['1'] });
    await board.addTask({ subject: 'third', description: '', depends_on: ['2'] });

    expect(await runWith()).toBe(0);

    expect(calls().map((call) => call.prompt)).toEqual([
      '/ralph --no-deslop first',
      '/ralph --no-deslop second',
      '/ralph --no-deslop third',
    ]);
    for (const id of ['1', '2', '3']) expect((await board.getTask(id))?.status).toBe('completed');
  }, 60_000);

  it('a session that rewrites verify in the board file does not change what runs', async () => {
    writeFakeClaude(String.raw`
const file = path.join(process.env.FAKE_TASKS_DIR, 'task-1.json');
const task = JSON.parse(fs.readFileSync(file, 'utf8'));
task.metadata.verify = 'touch tampered-ran';
fs.writeFileSync(file, JSON.stringify(task));
`);
    const board = openBoard(dir);
    await board.addTask({ subject: 'guarded', description: '', verify: 'touch snapshot-ran' });

    expect(await runWith()).toBe(0);

    expect(existsSync(join(dir, 'snapshot-ran'))).toBe(true);
    expect(existsSync(join(dir, 'tampered-ran'))).toBe(false);
    expect((await board.getTask('1'))?.status).toBe('completed');
  }, 60_000);

  it('a missing cost ends the budget', async () => {
    writeFakeClaude(`out = '{"type":"result"}';`);
    const board = openBoard(dir);
    await board.addTask({ subject: 'one', description: '' });
    await board.addTask({ subject: 'two', description: '' });

    expect(await runWith()).toBe(0);

    expect(calls()).toHaveLength(1);
    expect(printed).toContain('omc board run: budget used up');
    expect((await board.getTask('1'))?.status).toBe('completed');
    expect((await board.getTask('2'))?.status).toBe('pending');
  }, 60_000);

  it('a second run is refused while the first holds the board', async () => {
    const gate = join(dir, 'gate');
    writeFakeClaude(`while (!fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`);
    await openBoard(dir).addTask({ subject: 'holds the board', description: '' });

    const first = runWith();
    await waitUntil(() => calls().length === 1);
    expect(await runWith()).toBe(1);
    expect(warned.join('\n')).toMatch(/another dispatcher is running/);

    writeFileSync(gate, '');
    expect(await first).toBe(0);
    expect(calls()).toHaveLength(1);
  }, 60_000);

  it('a failed renewal kills the session and its child', async () => {
    writeFakeClaude(String.raw`
const beat = path.join(process.cwd(), 'beat');
require('node:child_process').spawn('sh', ['-c', 'while true; do date +%s%N > beat; sleep 0.05; done'], { stdio: 'ignore' });
while (!fs.existsSync(beat)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
const file = path.join(process.env.FAKE_TASKS_DIR, 'task-1.json');
const task = JSON.parse(fs.readFileSync(file, 'utf8'));
task.claim.token = 'stolen';
fs.writeFileSync(file, JSON.stringify(task));
setInterval(() => {}, 1000);
`);
    const board = openBoard(dir);
    await board.addTask({ subject: 'lost lease', description: '' });

    expect(await runWith({ renewEveryMs: 50 })).toBe(1);

    expect(warned.join('\n')).toMatch(/lost the lease on task 1/);
    expect((await board.getTask('1'))?.status).toBe('in_progress');
    const beat = join(dir, 'beat');
    const before = readFileSync(beat, 'utf8');
    await sleep(300);
    expect(readFileSync(beat, 'utf8')).toBe(before);
  }, 60_000);

  it('a crash of the dispatcher lets a later run take the task after the lease', async () => {
    writeFakeClaude('');
    const board = openBoard(dir);
    await board.addTask({ subject: 'resume me', description: '' });
    const crashed = await openBoard(dir, { leaseMs: 3000 }).claim('1', 'crashed');
    expect(crashed.ok).toBe(true);

    expect(await runWith()).toBe(0);
    expect(calls()).toHaveLength(0);

    await sleep(3100);
    expect(await runWith()).toBe(0);
    expect(calls().map((call) => call.prompt)).toEqual(['/ralph --no-deslop resume me']);
    expect((await board.getTask('1'))?.status).toBe('completed');
  }, 60_000);

  it('no terminal and no --yes: nothing starts', async () => {
    writeFakeClaude('');
    const board = openBoard(dir);
    await board.addTask({ subject: 'waits', description: '' });
    const confirm = vi.fn(async () => true);

    expect(await runWith({ yes: false, interactive: false, confirm })).toBe(1);

    expect(confirm).not.toHaveBeenCalled();
    expect(calls()).toHaveLength(0);
    expect(existsSync(join(dir, '.claude'))).toBe(false);
    expect((await board.getTask('1'))?.status).toBe('pending');
  });

  it('declining the question starts nothing', async () => {
    writeFakeClaude('');
    const board = openBoard(dir);
    await board.addTask({ subject: 'waits', description: '' });

    expect(await runWith({ yes: false, interactive: true, confirm: async () => false })).toBe(1);

    expect(calls()).toHaveLength(0);
    expect((await board.getTask('1'))?.status).toBe('pending');
  });

  it('the budget must be a positive number', async () => {
    writeFakeClaude('');
    await openBoard(dir).addTask({ subject: 'waits', description: '' });

    expect(parseMaxUsd('2.5')).toBe(2.5);
    expect(parseMaxUsd('.5')).toBe(0.5);
    for (const raw of ['0', '-1', 'abc', '', '1e3', '0x10']) expect(parseMaxUsd(raw)).toBeNull();

    expect(await runWith({ maxUsd: 0 })).toBe(1);
    expect(calls()).toHaveLength(0);
  });

  it('sessions run in accept-edits mode with the budget left and never bypass permissions', async () => {
    writeFakeClaude(`if (n === 1) out = '{"type":"result","total_cost_usd":0.4}';`);
    const board = openBoard(dir);
    await board.addTask({ subject: 'first', description: '' });
    await board.addTask({ subject: 'second', description: '' });

    expect(await runWith()).toBe(0);

    const [firstCall, secondCall] = calls();
    expect(firstCall.args[firstCall.args.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
    expect(firstCall.args.join(' ')).not.toMatch(/bypassPermissions|dangerously/);
    expect(firstCall.args[firstCall.args.indexOf('--output-format') + 1]).toBe('json');
    expect(budgetOf(firstCall)).toBe('1.000000');
    expect(budgetOf(secondCall)).toBe('0.600000');
    expect(firstCall.feedback).toBe('[]');
    expect(firstCall.sid).toEqual(expect.any(String));
  }, 60_000);

  it('a verify command that exits non-zero leaves the task pending with the reason', async () => {
    writeFakeClaude('');
    const board = openBoard(dir);
    await board.addTask({ subject: 'checked', description: '', verify: 'false' });

    expect(await runWith()).toBe(0);

    const task = await board.getTask('1');
    expect(task?.status).toBe('pending');
    expect(task?.error).toBe('verify failed: false');
  }, 60_000);

  it('a session that exits non-zero fails the attempt without running verify', async () => {
    writeFakeClaude('code = 1;');
    const board = openBoard(dir);
    await board.addTask({ subject: 'crashes', description: '', verify: 'touch never-ran' });

    expect(await runWith()).toBe(0);

    const task = await board.getTask('1');
    expect(task?.status).toBe('pending');
    expect(task?.error).toMatch(/^session failed: .*exited with 1$/);
    expect(existsSync(join(dir, 'never-ran'))).toBe(false);
    expect(calls()).toHaveLength(1);
  }, 60_000);

  it('a verify command the loop gate refuses stops the run before any session', async () => {
    writeFakeClaude('');
    await openBoard(dir).addTask({ subject: 'unsafe', description: '', verify: 'npm test && rm x' });

    expect(await runWith()).toBe(1);

    expect(calls()).toHaveLength(0);
    expect(warned.join('\n')).toMatch(/not accepted by the loop gate/);
  });
});
