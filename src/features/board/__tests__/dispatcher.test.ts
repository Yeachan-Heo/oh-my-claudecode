import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { absoluteDirRule, parseMaxUsd, runBoardDispatcher, type BoardRunOptions } from '../dispatcher.js';
import { openBoard, type Board } from '../store.js';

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

/** Three failed attempts in a row: the third one blocks the task. */
async function blockTask(board: Board, taskId: string): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const claim = await board.claim(taskId, 'w1');
    if (!claim.ok) throw new Error(`claim refused: ${claim.error}`);
    await board.fail(taskId, { worker: 'w1', token: claim.claimToken }, `attempt ${attempt} failed`);
  }
}

/** A process that has exited, or is a zombie waiting for its parent to reap it, is not alive. */
function processAlive(pid: number): boolean {
  try {
    const state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', stdio: 'pipe' }).trim();
    return state !== '' && !state.startsWith('Z');
  } catch {
    return false;
  }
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
// The dispatcher renews the lease under the claim lock, which this session does not take. A renewal that read the file
// before the steal renames its own copy over it, so the steal is repeated until a renewal reads it and kills the session.
const steal = () => {
  const task = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (task.claim.token === 'stolen') return;
  task.claim.token = 'stolen';
  // Written beside the task and renamed over it, so a kill mid-write never leaves a cut-off task file.
  // The temp name does not match the board's task pattern, so the board never reads it as a task.
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(task));
  fs.renameSync(tmp, file);
};
steal();
setInterval(steal, 5);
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
    await openBoard(dir).addTask({ subject: 'unsafe', description: '', verify: 'npm test && rm x\u001b[2J' });

    expect(await runWith()).toBe(1);

    expect(calls()).toHaveLength(0);
    expect(warned.join('\n')).toMatch(/not accepted by the loop gate/);
    expect(warned.join('\n')).not.toContain('\u001b');
  });

  it.each(['SIGHUP', 'SIGINT', 'SIGTERM'] as const)('%s ends the session and its process group, and frees the task', async (signal) => {
    // The session starts a background child in its own group. The child keeps a heartbeat file while it lives.
    writeFakeClaude(String.raw`
require('node:child_process').spawn('sh', ['-c', 'while true; do date +%s%N > beat; sleep 0.05; done'], { stdio: 'ignore' });
setInterval(() => {}, 1000);
`);
    const board = openBoard(dir);
    await board.addTask({ subject: 'long work', description: '' });

    const run = runWith();
    const beat = join(dir, 'beat');
    await waitUntil(() => existsSync(beat));
    // The dispatcher's own stop listener runs in this process; no real signal reaches the test runner.
    process.emit(signal);

    expect(await run).toBe(128 + osConstants.signals[signal]);
    expect(warned.join('\n')).toContain(`stopped by ${signal}; task 1 released`);
    const task = await board.getTask('1');
    expect(task?.status).toBe('pending');
    expect(task?.metadata?.failed_attempts).toBeUndefined();
    const stopped = readFileSync(beat, 'utf8');
    await sleep(300);
    expect(readFileSync(beat, 'utf8')).toBe(stopped);
  }, 60_000);

  it('the session gets only ralph\'s read-only git rules and the verify rule', async () => {
    writeFakeClaude('');
    await openBoard(dir).addTask({ subject: 'scoped', description: '' });

    expect(await runWith()).toBe(0);

    const [call] = calls();
    const tools = call.args[call.args.indexOf('--allowedTools') + 1].split(',');
    expect(tools).toEqual([
      'Bash(git status)',
      'Bash(git log)',
      'Bash(git diff)',
      'Bash(git rev-parse)',
      'Bash(git show)',
      'Bash(git merge-base)',
      'Bash(omc ralph verify:*)',
    ]);
    expect(tools.filter((rule) => rule.startsWith('Bash(gh '))).toEqual([]);
    expect(tools).not.toContain('Read');
    expect(tools).not.toContain('Write');
    expect(tools).not.toContain('Edit');
  }, 60_000);

  it('a task blocked when the run starts stays out of that run, even after a retry', async () => {
    const gate = join(dir, 'gate');
    writeFakeClaude(`while (!fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`);
    const board = openBoard(dir);
    await board.addTask({ subject: 'running', description: '' });
    await board.addTask({ subject: 'blocked at start', description: '' });
    await blockTask(board, '2');

    const first = runWith();
    await waitUntil(() => calls().length === 1);
    expect((await board.retry('2')).ok).toBe(true);
    writeFileSync(gate, '');

    expect(await first).toBe(0);
    expect(calls().map((call) => call.prompt)).toEqual(['/ralph --no-deslop running']);
    expect((await board.getTask('2'))?.status).toBe('pending');
  }, 60_000);

  it('a retried task runs in the next run, and the task that depends on it follows', async () => {
    writeFakeClaude('');
    const board = openBoard(dir);
    await board.addTask({ subject: 'retried', description: '' });
    await board.addTask({ subject: 'after', description: '', depends_on: ['1'] });
    await blockTask(board, '1');

    expect(await runWith()).toBe(0);
    expect(calls()).toHaveLength(0);
    expect(printed).toContain('omc board run: no task left to run');

    expect((await board.retry('1')).ok).toBe(true);
    expect(await runWith()).toBe(0);

    expect(calls().map((call) => call.prompt)).toEqual(['/ralph --no-deslop retried', '/ralph --no-deslop after']);
    expect((await board.getTask('1'))?.status).toBe('completed');
    expect((await board.getTask('2'))?.status).toBe('completed');
  }, 60_000);

  it('the session reads project and local settings only, even with OMC_AFK_INCLUDE_USER_SETTINGS=1', async () => {
    vi.stubEnv('OMC_AFK_INCLUDE_USER_SETTINGS', '1');
    writeFakeClaude('');
    await openBoard(dir).addTask({ subject: 'isolated', description: '' });

    expect(await runWith()).toBe(0);

    const [call] = calls();
    expect(call.args[call.args.indexOf('--setting-sources') + 1]).toBe('project,local');
  }, 60_000);

  it('the session cannot edit or write the board folder', async () => {
    writeFakeClaude('');
    await openBoard(dir).addTask({ subject: 'guarded board', description: '' });

    expect(await runWith()).toBe(0);

    const boardDir = join(getOmcRoot(dir), 'state', 'board').replace(/\\/g, '/');
    // Claude Code matches the rule on the POSIX form of the path: a drive becomes `/c`, and the leading `//` marks it absolute.
    const posix = boardDir.replace(/^([A-Za-z]):/, (_match, drive: string) => `/${drive.toLowerCase()}`);
    const rooted = posix.startsWith('/') ? posix : `/${posix}`;
    const [call] = calls();
    expect(call.args[call.args.indexOf('--disallowedTools') + 1].split(',')).toEqual(
      ['Edit', 'Write', 'MultiEdit'].map((tool) => `${tool}(/${rooted}/**)`),
    );
  }, 60_000);

  it('writes absolute permission rules for Windows drive, extended and UNC paths', () => {
    expect(absoluteDirRule('Edit', 'C:\\proj\\.omc\\state\\board')).toBe('Edit(//c/proj/.omc/state/board/**)');
    expect(absoluteDirRule('MultiEdit', '\\\\?\\C:\\proj\\.omc\\state\\board')).toBe('MultiEdit(//c/proj/.omc/state/board/**)');
    expect(absoluteDirRule('Write', '\\\\srv\\share\\proj\\.omc\\state\\board')).toBe('Write(///srv/share/proj/.omc/state/board/**)');
  });

  it('the run warns before it asks that verify runs the code the session changed', async () => {
    writeFakeClaude('');
    await openBoard(dir).addTask({ subject: 'checked', description: '', verify: 'touch verified-ran' });
    let warnedBeforeAsk = false;

    const code = await runWith({
      yes: false,
      confirm: async () => {
        warnedBeforeAsk = printed.some((line) => line.startsWith('verify runs after each session'));
        return true;
      },
    });

    expect(code).toBe(0);
    expect(warnedBeforeAsk).toBe(true);
  }, 60_000);

  it('a stop signal received during verify ends the run before the attempt counts', async () => {
    writeFakeClaude('');
    // The verify command sends SIGINT to the run's process, then fails. The gate accepts only a bare name, so it is found on PATH.
    writeFileSync(join(dir, 'signal-check'), '#!/bin/sh\nkill -INT "$OMC_TEST_RUN_PID"\nexit 1\n');
    chmodSync(join(dir, 'signal-check'), 0o755);
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('OMC_TEST_RUN_PID', String(process.pid));
    const board = openBoard(dir);
    await board.addTask({ subject: 'checked', description: '', verify: 'signal-check' });

    expect(await runWith()).toBe(128 + osConstants.signals.SIGINT);

    expect(warned.join('\n')).toContain('stopped by SIGINT; task 1 released');
    const task = await board.getTask('1');
    expect(task?.status).toBe('pending');
    expect(task?.error).toBeUndefined();
    expect(task?.metadata?.failed_attempts).toBeUndefined();
  }, 60_000);

  it('a terminal Ctrl+C that also reaches the verify command ends the run and frees the task', async () => {
    writeFakeClaude('');
    // A terminal sends SIGINT to the whole foreground group: the run and the verify command both get it, and the command dies of it.
    writeFileSync(join(dir, 'group-signal-check'), '#!/bin/sh\nkill -INT "$OMC_TEST_RUN_PID"\nkill -INT $$\n');
    chmodSync(join(dir, 'group-signal-check'), 0o755);
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('OMC_TEST_RUN_PID', String(process.pid));
    const board = openBoard(dir);
    await board.addTask({ subject: 'checked', description: '', verify: 'group-signal-check' });

    expect(await runWith()).toBe(128 + osConstants.signals.SIGINT);

    expect(warned.join('\n')).toContain('stopped by SIGINT; task 1 released');
    const task = await board.getTask('1');
    expect(task?.status).toBe('pending');
    expect(task?.error).toBeUndefined();
    expect(task?.metadata?.failed_attempts).toBeUndefined();
  }, 60_000);

  it('a stop signal that arrives just after a failed verify command ends the run before the attempt counts', async () => {
    writeFakeClaude('');
    // On a busy machine the run can see the signal only after the command has ended.
    writeFileSync(join(dir, 'late-signal-check'), '#!/bin/sh\n(sleep 0.1; kill -INT "$OMC_TEST_RUN_PID") </dev/null >/dev/null 2>&1 &\nexit 1\n');
    chmodSync(join(dir, 'late-signal-check'), 0o755);
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('OMC_TEST_RUN_PID', String(process.pid));
    const board = openBoard(dir);
    await board.addTask({ subject: 'checked', description: '', verify: 'late-signal-check' });

    expect(await runWith()).toBe(128 + osConstants.signals.SIGINT);

    expect(warned.join('\n')).toContain('stopped by SIGINT; task 1 released');
    const task = await board.getTask('1');
    expect(task?.status).toBe('pending');
    expect(task?.metadata?.failed_attempts).toBeUndefined();
  }, 60_000);

  it('a task subject with terminal codes is printed without them', async () => {
    writeFakeClaude('');
    await openBoard(dir).addTask({ subject: 'evil\u001b[2Jsubject', description: '' });

    expect(await runWith()).toBe(0);

    expect(printed.join('\n')).toContain('evil [2Jsubject');
    expect(printed.join('\n')).not.toContain('\u001b');
  }, 60_000);

  it('a process the session leaves in its group is ended when the session exits', async () => {
    const pidFile = join(dir, 'leftover.pid');
    let leftoverPid = 0;
    // afterEach removes dir, and it runs before onTestFinished, so the pid is read from pidFile while the run settles.
    onTestFinished(() => {
      if (leftoverPid <= 0) return;
      try {
        process.kill(leftoverPid, 'SIGKILL');
      } catch {
        // The process has already ended.
      }
    });
    writeFakeClaude(String.raw`
require('node:child_process').spawn('sh', ['-c', 'echo $$ > leftover.pid; exec sleep 30'], { stdio: 'ignore' }).unref();
const pidWritten = setInterval(() => {
  if (fs.existsSync('leftover.pid') && fs.readFileSync('leftover.pid', 'utf8').trim() !== '') clearInterval(pidWritten);
}, 10);
`);
    await openBoard(dir).addTask({ subject: 'leaves a process', description: '' });
    const code = await runWith().finally(() => {
      if (existsSync(pidFile)) leftoverPid = Number(readFileSync(pidFile, 'utf8'));
    });
    expect(code).toBe(0);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await waitUntil(() => !processAlive(pid));
  }, 60_000);

  it('a lost lease spends the whole budget before the run reports what is left', async () => {
    writeFakeClaude(String.raw`
out = '';
const file = path.join(process.env.FAKE_TASKS_DIR, 'task-1.json');
// The dispatcher renews the lease under the claim lock, which this session does not take. A renewal that read the file
// before the steal renames its own copy over it, so the steal is repeated until a renewal reads it and kills the session.
const steal = () => {
  const task = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (task.claim.token === 'stolen') return;
  task.claim.token = 'stolen';
  // Written beside the task and renamed over it, so a kill mid-write never leaves a cut-off task file.
  // The temp name does not match the board's task pattern, so the board never reads it as a task.
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(task));
  fs.renameSync(tmp, file);
};
steal();
setInterval(steal, 5);
`);
    await openBoard(dir).addTask({ subject: 'lost lease', description: '' });

    expect(await runWith({ renewEveryMs: 50 })).toBe(1);

    expect(printed).toContain('omc board run: budget left $0.000000');
  }, 60_000);

  it('a session whose child keeps stdout open ends once the session has exited', async () => {
    const pidFile = join(dir, 'grandchild.pid');
    writeFakeClaude(String.raw`
require('node:child_process').spawn('sh', ['-c', 'echo $$ > grandchild.pid; exec sleep 600'], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] }).unref();
const pidWritten = setInterval(() => {
  if (fs.existsSync('grandchild.pid') && fs.readFileSync('grandchild.pid', 'utf8').trim() !== '') clearInterval(pidWritten);
}, 10);
`);
    const board = openBoard(dir);
    await board.addTask({ subject: 'leaves a child', description: '' });
    try {
      const run = runWith();
      await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
      expect(await run).toBe(0);
      expect((await board.getTask('1'))?.status).toBe('completed');
    } finally {
      if (existsSync(pidFile)) {
        try {
          const pid = Number(readFileSync(pidFile, 'utf8'));
          if (pid > 0) process.kill(pid, 'SIGKILL');
        } catch {
          // The child has already ended.
        }
      }
    }
  }, 60_000);
});
