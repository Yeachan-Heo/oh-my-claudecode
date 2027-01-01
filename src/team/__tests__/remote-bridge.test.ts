/**
 * Tests of the leader's bridge. A fake ssh script first on PATH plays the host: it answers worker_probe, worker_state and worker_get,
 * and for worker_sync it plays one scripted connection per ssh start and logs what the leader sends. The clock is a manual one: a test
 * fires a timer by hand and never waits for a real interval. Each test runs with HOME, USERPROFILE and OMC_HOME in a temporary
 * directory; the tests that need a branch create a real git repository in it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { userSshHostsPath } from '../../lib/ssh-hosts.js';
import { getBranchName } from '../git-worktree.js';
import { readRemoteLink } from '../remote-link.js';
import { type BridgeClock, type BridgeRetry, syncRemoteWorker } from '../remote-bridge.js';
import { remoteWorkerId } from '../remote-protocol.js';
import { teamListMailbox } from '../team-ops.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';

const SKIP_ON_WINDOWS = process.platform === 'win32';
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'PATH',
  'OMC_TEAM_REMOTE_HOME',
  'FAKE_SSH_LOG',
  'FAKE_SSH_COUNT',
  'FAKE_SSH_SCRIPT',
  'FAKE_SSH_PROBE',
  'FAKE_SSH_STATE',
  'FAKE_SSH_FILE',
] as const;
const TEAM = 'bridge-team';
const WORKER = 'worker-1';
const WORKER_ID = remoteWorkerId(TEAM, WORKER, 'instance-bridge');
const HOST_ID = '6f1c2b3a-0000-4000-8000-000000000001';
const START = Date.parse('2027-01-01T00:00:00.000Z');
const ATTEMPT = 'attempt-1';
const TOKEN = 'claim-token-1';
const API_ID = '3b1f7c2e-1111-4222-8333-444455556666';
const SEND_ID = '3b1f7c2e-1111-4222-8333-444455557777';
const CHECKPOINT_ID = '3b1f7c2e-1111-4222-8333-444455558888';
const RETRY_MS = 1000;
const PING_MS = 15_000;
const SCAN_MS = 1_000;
const MESSAGE_ID = '3b1f7c2e-1111-4222-8333-444455550000';
const PROGRESS_MS = 7000;
const PART_BYTES = 32 * 1024;
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Bridge Test',
  GIT_AUTHOR_EMAIL: 'bridge-test@example.invalid',
  GIT_COMMITTER_NAME: 'Bridge Test',
  GIT_COMMITTER_EMAIL: 'bridge-test@example.invalid',
};

let base = '';
const saved = new Map<string, string | undefined>();

/**
 * The fake ssh. The first line of a connection names the operation. worker_sync runs the connection given by the script: its host lines,
 * then, when the script says so, the end of the connection. A leader file is answered with stored when echoStored is set, and a ping ends
 * the connection when exitOnPing is set. The leader's lines are logged to FAKE_SSH_LOG; input_ended marks the end of the leader's input.
 */
const FAKE_SSH = String.raw`#!/usr/bin/env node
const fs = require('fs');
const crypto = require('crypto');

let head = null;
let pending = '';
let connection = null;
let buffered = '';

function log(text) {
  fs.appendFileSync(process.env.FAKE_SSH_LOG, text);
}

function onLeaderInput(text) {
  log(text);
  if (connection === null) return;
  buffered += text;
  const lines = buffered.split('\n');
  buffered = lines.pop();
  for (const line of lines) {
    if (line === '') continue;
    const value = JSON.parse(line);
    if (connection.echoStored && value.event === 'file') {
      process.stdout.write(JSON.stringify({ event: 'stored', path: value.path, sha256: value.sha256 }) + '\n');
    }
    if (connection.exitOnPing && value.event === 'ping') process.exit(1);
  }
}

function serve(rest) {
  if (head.op === 'worker_probe') {
    process.stdout.write(process.env.FAKE_SSH_PROBE + '\n', () => process.exit(0));
    return;
  }
  if (head.op === 'worker_state') {
    process.stdout.write(process.env.FAKE_SSH_STATE + '\n', () => process.exit(0));
    return;
  }
  if (head.op === 'worker_get') {
    const bytes = fs.readFileSync(process.env.FAKE_SSH_FILE);
    const header = { event: 'file', size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    process.stdout.write(Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), bytes]), () => process.exit(0));
    return;
  }
  if (head.op !== 'worker_sync') process.exit(2);
  const count = fs.existsSync(process.env.FAKE_SSH_COUNT) ? Number(fs.readFileSync(process.env.FAKE_SSH_COUNT, 'utf8')) : 0;
  fs.writeFileSync(process.env.FAKE_SSH_COUNT, String(count + 1));
  const scripts = JSON.parse(fs.readFileSync(process.env.FAKE_SSH_SCRIPT, 'utf8'));
  connection = scripts[Math.min(count, scripts.length - 1)];
  const current = connection;
  process.stdout.write(current.lines.map((line) => line + '\n').join(''), () => {
    if (current.exit) process.exit(1);
  });
  if (rest !== '') onLeaderInput(rest);
}

process.stdin.on('data', (chunk) => {
  if (head === null) {
    pending += chunk.toString('utf8');
    const end = pending.indexOf('\n');
    if (end === -1) return;
    head = JSON.parse(pending.slice(0, end));
    const rest = pending.slice(end + 1);
    pending = '';
    serve(rest);
    return;
  }
  if (connection !== null) onLeaderInput(chunk.toString('utf8'));
});
process.stdin.on('end', () => {
  if (head !== null && head.op === 'worker_sync') log('input_ended\n');
  process.exit(0);
});
`;

/**
 * A clock the test moves by hand. A timer runs only when the test fires it; firing moves the clock by its delay. `active(ms)` tells
 * whether a timer of that delay is waiting, and `cancelled(ms)` whether one of that delay was stopped.
 */
function manualClock(): {
  clock: BridgeClock;
  fire(ms: number): boolean;
  active(ms: number): boolean;
  cancelled(ms: number): boolean;
} {
  let now = START;
  const timers: Array<{ ms: number; run: () => void; active: boolean; cancelled: boolean }> = [];
  const clock: BridgeClock = {
    now: () => now,
    setTimer: (run, ms) => {
      const timer = { ms, run, active: true, cancelled: false };
      timers.push(timer);
      return () => {
        timer.active = false;
        timer.cancelled = true;
      };
    },
  };
  const active = (ms: number): boolean => timers.some((timer) => timer.active && timer.ms === ms);
  const cancelled = (ms: number): boolean => timers.some((timer) => timer.cancelled && timer.ms === ms);
  const fire = (ms: number): boolean => {
    const timer = timers.find((entry) => entry.active && entry.ms === ms);
    if (timer === undefined) return false;
    timer.active = false;
    now += ms;
    timer.run();
    return true;
  };
  return { clock, fire, active, cancelled };
}

/** Waits until `ready` holds. The fake host runs as a real process, so the wait polls with a real pause under a generous limit. */
async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('the bridge did not reach the expected state');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Waits until the bridge has lost its connection and set the pause before the next one, then lets that pause pass. */
async function passRetryPause(
  fire: (ms: number) => boolean,
  active: (ms: number) => boolean,
  cancelled: (ms: number) => boolean,
): Promise<void> {
  await until(() => active(RETRY_MS) && cancelled(RETRY_MS));
  expect(fire(RETRY_MS)).toBe(true);
}

/** Fires the scan tick of the open connection until `ready` holds. The scan is the tick that sends a nudge. */
async function scanUntil(fire: (ms: number) => boolean, active: (ms: number) => boolean, ready: () => boolean): Promise<void> {
  await until(() => {
    if (active(SCAN_MS)) fire(SCAN_MS);
    return ready();
  });
}

/** Fires the scan tick of the open connection `times` times. Each firing is one scan of the leader's files and mailbox. */
function fireScans(fire: (ms: number) => boolean, times: number): void {
  for (let index = 0; index < times; index += 1) expect(fire(SCAN_MS)).toBe(true);
}

/** Writes one message to the worker that the worker has not read yet. */
function writeWaitingMessage(): void {
  writeFileSync(join(teamStateRoot(base, TEAM), 'mailbox', `${WORKER}.json`), JSON.stringify({
    messages: [{
      message_id: MESSAGE_ID,
      from_worker: 'leader-fixed',
      to_worker: WORKER,
      body: 'Start the next task',
      created_at: new Date(START).toISOString(),
    }],
  }));
}

/** How many nudge lines the leader has sent. */
function nudgeCount(): number {
  return sentLines().filter((line) => line !== 'input_ended' && line.event === 'nudge').length;
}

/** One scripted ssh connection of worker_sync: its host lines, and how it ends. */
interface Connection {
  lines: object[];
  /** The fake host ends the connection right after its lines. */
  exit?: boolean;
  /** The fake host answers every leader file with stored. */
  echoStored?: boolean;
  /** The fake host ends the connection when the leader sends a ping. */
  exitOnPing?: boolean;
}

/** The scripted connections, one per worker_sync start; the last one repeats. */
function connections(...list: Connection[]): void {
  writeFileSync(join(base, 'script.json'), JSON.stringify(list.map((entry) => ({ ...entry, lines: entry.lines.map((line) => JSON.stringify(line)) }))));
}

/** A single connection with these host lines. */
function hostLines(lines: object[]): void {
  connections({ lines });
}

function state(fields: { run: number; alive: boolean; drained: boolean; head?: string; exit?: { code: number | null; reason: string } }): object {
  return {
    event: 'state',
    launch_attempt_id: fields.run > 0 ? ATTEMPT : '',
    dirty: false,
    now: new Date(START).toISOString(),
    ...fields,
    head: fields.head ?? '',
  };
}

/** The answer of worker_state on the host, which the leader reads when a task is completed. */
function setWorkerState(fields: Record<string, unknown>): void {
  process.env.FAKE_SSH_STATE = JSON.stringify({
    event: 'state',
    alive: false,
    run: 1,
    launch_attempt_id: ATTEMPT,
    head: '',
    dirty: false,
    drained: true,
    now: new Date(START).toISOString(),
    ...fields,
  });
}

/** Host lines that carry a file: one line per part of at most 32 KiB. */
function fileLines(path: string, bytes: Buffer): object[] {
  const sha256 = sha256Of(bytes);
  const parts = Math.max(1, Math.ceil(bytes.length / PART_BYTES));
  return Array.from({ length: parts }, (_, part) => ({
    event: 'file',
    path,
    sha256,
    part,
    parts,
    data: bytes.subarray(part * PART_BYTES, (part + 1) * PART_BYTES).toString('base64'),
  }));
}

/** Host lines of a team API request: the JSON arguments, in parts of at most 32 KiB. */
function apiLines(seq: number, id: string, op: string, args: object): object[] {
  const bytes = Buffer.from(JSON.stringify(args), 'utf8');
  const parts = Math.max(1, Math.ceil(bytes.length / PART_BYTES));
  return Array.from({ length: parts }, (_, part) => ({
    event: 'api',
    seq,
    id,
    op,
    part,
    parts,
    data: bytes.subarray(part * PART_BYTES, (part + 1) * PART_BYTES).toString('base64'),
  }));
}

function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The lines the leader sent to the fake host, parsed. The end of the input is a line of its own, and is reported as input_ended. */
function sentLines(): Array<Record<string, unknown> | 'input_ended'> {
  const logPath = join(base, 'ssh.log');
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => (line === 'input_ended' ? 'input_ended' : (JSON.parse(line) as Record<string, unknown>)));
}

/** The replies the leader sent for one request id. */
function repliesTo(id: string): Array<Record<string, unknown>> {
  return sentLines().filter((line): line is Record<string, unknown> => line !== 'input_ended' && line.event === 'reply' && line.id === id);
}

/** The team API envelope the leader replied with for one request id, from its first part. */
function replyEnvelope(id: string): Record<string, unknown> {
  const [reply] = repliesTo(id);
  if (reply === undefined) throw new Error(`the leader sent no reply to ${id}`);
  return JSON.parse(Buffer.from(String(reply.data), 'base64').toString('utf8')) as Record<string, unknown>;
}

/** Writes the leader's state of the team: one remote worker, and the files the leader sends from the team state. */
function writeTeam(): void {
  const root = teamStateRoot(base, TEAM);
  for (const dir of ['tasks', 'mailbox', 'events', `workers/${WORKER}`]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(absPath(base, TeamPaths.config(TEAM)), JSON.stringify({
    instance_id: 'instance-bridge',
    name: TEAM,
    task: 'bridge',
    agent_type: 'executor',
    worker_count: 1,
    max_workers: 20,
    tmux_session: 'bridge-session',
    workers: [{
      name: WORKER,
      index: 1,
      role: 'executor',
      worker_cli: 'claude',
      assigned_tasks: [],
      launch_attempt_id: ATTEMPT,
      worktree_path: join(base, 'worktree'),
      remote: { host: 'build', workspace: '/home/build/repo', worker_id: WORKER_ID },
    }],
    created_at: new Date(START).toISOString(),
    next_task_id: 1,
  }, null, 2));
  writeFileSync(join(root, 'config.json'), '{"name":"bridge-team"}\n');
}

/** The task 1 of the worker, in the given status, claimed with TOKEN. */
function writeTask(status: string): void {
  writeFileSync(absPath(base, TeamPaths.taskFile(TEAM, '1')), JSON.stringify({
    id: '1',
    subject: 'bridge task',
    description: 'a task the worker owns',
    status,
    owner: WORKER,
    claim: { owner: WORKER, token: TOKEN, leased_until: new Date(Date.now() + 24 * 3_600_000).toISOString(), launch_attempt_id: ATTEMPT },
    created_at: new Date(START).toISOString(),
    version: 1,
  }, null, 2));
}

function taskStatus(): string {
  return (JSON.parse(readFileSync(absPath(base, TeamPaths.taskFile(TEAM, '1')), 'utf8')) as { status: string }).status;
}

function writeSpec(overrides: Record<string, unknown> = {}): string {
  const path = join(base, 'remote.json');
  writeFileSync(path, JSON.stringify({
    host: 'build',
    host_id: HOST_ID,
    repo: base,
    team: TEAM,
    worker: WORKER,
    worker_id: WORKER_ID,
    agent: 'claude',
    model: null,
    effort: null,
    role: null,
    base_commit: 'a'.repeat(40),
    ...overrides,
  }));
  return path;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV },
  }).trim();
}

/**
 * A real repository with the worker's branch in the leader's worktree. The branch is at `first`; `second` is one commit ahead of it, the
 * head the host reports. Both commits are empty, so the worktree stays clean while the branch moves.
 */
function setupRepo(): { first: string; second: string } {
  const worktree = join(base, 'worktree');
  git(base, ['init', '-q']);
  git(base, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const branch = getBranchName(TEAM, WORKER);
  git(base, ['worktree', 'add', '-q', '-b', branch, worktree, 'HEAD']);
  const first = git(base, ['rev-parse', 'HEAD']);
  git(worktree, ['commit', '-q', '--allow-empty', '-m', 'worker work']);
  const second = git(worktree, ['rev-parse', 'HEAD']);
  git(base, ['update-ref', `refs/heads/${branch}`, first]);
  return { first, second };
}

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-bridge-')));
  const binDir = join(base, 'bin');
  mkdirSync(binDir);
  const fake = join(binDir, 'ssh');
  writeFileSync(fake, FAKE_SSH);
  chmodSync(fake, 0o755);
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.OMC_HOME = base;
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ''}`;
  process.env.FAKE_SSH_LOG = join(base, 'ssh.log');
  process.env.FAKE_SSH_COUNT = join(base, 'count');
  process.env.FAKE_SSH_SCRIPT = join(base, 'script.json');
  process.env.FAKE_SSH_PROBE = JSON.stringify({ event: 'worker_probe', protocol: 1, omc_version: 'test', host_id: HOST_ID, base: null, warnings: [] });
  setWorkerState({});
  delete process.env.FAKE_SSH_FILE;
  delete process.env.OMC_TEAM_REMOTE_HOME;
  mkdirSync(dirname(userSshHostsPath()), { recursive: true });
  writeFileSync(userSshHostsPath(), JSON.stringify([{ name: 'build', host: 'build.example.invalid' }]));
  writeTeam();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  rmSync(base, { recursive: true, force: true });
});

describe.skipIf(SKIP_ON_WINDOWS)('syncRemoteWorker', () => {
  it('ends when the host has drained a run, closes the input and keeps the link record', async () => {
    hostLines([state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock } = manualClock();

    const code = await syncRemoteWorker(writeSpec(), { cwd: base, clock });

    expect(code).toBe(0);
    const lines = sentLines();
    expect(lines[0]).toMatchObject({ op: 'worker_sync', worker_id: WORKER_ID });
    expect(lines).toContainEqual(expect.objectContaining({ event: 'file', path: 'config.json' }));
    expect(lines.at(-1)).toBe('input_ended');
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ host: 'build', state: 'ended', launch_attempt_id: ATTEMPT });
  });

  it('does not end on a state with no run, and takes the exit code of the run that follows', async () => {
    hostLines([
      state({ run: 0, alive: false, drained: true }),
      state({ run: 1, alive: false, drained: true, exit: { code: 3, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(3);
  });

  it('ends with the superseded error when a newer connection takes over the worker', async () => {
    hostLines([{ event: 'superseded' }]);
    const { clock } = manualClock();

    await expect(syncRemoteWorker(writeSpec(), { cwd: base, clock })).rejects.toMatchObject({ code: 'superseded' });
  });

  it('refuses a host whose id is not the one of the spec, before any file is sent', async () => {
    process.env.FAKE_SSH_PROBE = JSON.stringify({ event: 'worker_probe', protocol: 1, omc_version: 'test', host_id: 'another-host', base: null, warnings: [] });
    hostLines([]);
    const { clock } = manualClock();

    await expect(syncRemoteWorker(writeSpec(), { cwd: base, clock })).rejects.toMatchObject({ code: 'peer_changed' });
    expect(sentLines().some((line) => line !== 'input_ended' && line.event === 'file')).toBe(false);
  });

  it('refuses a spec whose worker is not a remote worker of the team', async () => {
    const config = JSON.parse(readFileSync(absPath(base, TeamPaths.config(TEAM)), 'utf8')) as { workers: Array<Record<string, unknown>> };
    delete config.workers[0].remote;
    writeFileSync(absPath(base, TeamPaths.config(TEAM)), JSON.stringify(config));
    const { clock } = manualClock();

    await expect(syncRemoteWorker(writeSpec(), { cwd: base, clock })).rejects.toMatchObject({ code: 'worker_mismatch' });
  });

  it('answers a team API request the leader refuses with a reply on the same connection', async () => {
    hostLines([
      ...apiLines(1, API_ID, 'create-task', { team_name: TEAM, from_worker: WORKER }),
      state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    await syncRemoteWorker(writeSpec(), { cwd: base, clock });

    expect(repliesTo(API_ID)).toHaveLength(1);
    expect(replyEnvelope(API_ID)).toMatchObject({ ok: false, error: { code: 'op_not_allowed' } });
  });

  it('opens the connection again after a lost one, once the retry pause has passed', async () => {
    connections(
      { lines: [], exit: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active, cancelled } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    await passRetryPause(fire, active, cancelled);

    expect(await run).toBe(0);
    expect(readFileSync(process.env.FAKE_SSH_COUNT ?? '', 'utf8')).toBe('2');
  });

  it('fails with no_progress when nothing arrives for timeoutMs', async () => {
    hostLines([]);
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, timeoutMs: PROGRESS_MS });
    await until(() => active(PROGRESS_MS));
    expect(fire(PROGRESS_MS)).toBe(true);

    await expect(run).rejects.toMatchObject({ code: 'no_progress' });
  });

  it('delivers one message when the connection drops after a send-message', async () => {
    const args = { team_name: TEAM, from_worker: WORKER, to_worker: WORKER, body: 'hello' };
    connections(
      { lines: apiLines(1, SEND_ID, 'send-message', args), exit: true },
      { lines: [...apiLines(1, SEND_ID, 'send-message', args), state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active, cancelled } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    await passRetryPause(fire, active, cancelled);

    expect(await run).toBe(0);
    const messages = (await teamListMailbox(TEAM, WORKER, base)).filter((message) => message.body === 'hello');
    expect(messages).toHaveLength(1);
    expect(messages[0]?.message_id).toBe(SEND_ID);
    expect(repliesTo(SEND_ID)).toHaveLength(1);
  });

  it('completes a task sent while the link is down before the sync ends', async () => {
    writeTask('in_progress');
    const args = { team_name: TEAM, task_id: '1', from: 'in_progress', to: 'completed', claim_token: TOKEN };
    connections(
      { lines: [], exit: true },
      { lines: [...apiLines(1, API_ID, 'transition-task-status', args), state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active, cancelled } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    await passRetryPause(fire, active, cancelled);

    expect(await run).toBe(0);
    expect(replyEnvelope(API_ID)).toMatchObject({ ok: true });
    expect(taskStatus()).toBe('completed');
  });

  it('keeps the task in progress when the worker copy on the host is dirty', async () => {
    writeTask('in_progress');
    setWorkerState({ dirty: true });
    const args = { team_name: TEAM, task_id: '1', from: 'in_progress', to: 'completed', claim_token: TOKEN };
    hostLines([
      ...apiLines(1, API_ID, 'transition-task-status', args),
      state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(replyEnvelope(API_ID)).toMatchObject({ ok: false, error: { code: 'worktree_dirty' } });
    expect(taskStatus()).toBe('in_progress');
  });

  it('stores a verdict only after its branch is in the leader, when it arrives just before the end', async () => {
    const { second } = setupRepo();
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(git(base, ['rev-parse', `refs/heads/${getBranchName(TEAM, WORKER)}`])).toBe(second);
    expect(existsSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, `verdict-1-${ATTEMPT}.json`))).toBe(true);
    expect(sentLines()).toContainEqual(expect.objectContaining({ event: 'stored', path: verdictPath }));
  });

  it('does not let a 60 KiB checkpoint block the next message', async () => {
    const checkpoint = { team_name: TEAM, task_id: '1', worker: WORKER, claim_token: TOKEN, task_version: 1, sequence: 1, resume_payload: 'x'.repeat(60 * 1024) };
    hostLines([
      ...apiLines(1, CHECKPOINT_ID, 'write-task-checkpoint', checkpoint),
      ...apiLines(2, SEND_ID, 'send-message', { team_name: TEAM, from_worker: WORKER, to_worker: WORKER, body: 'after checkpoint' }),
      state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(repliesTo(CHECKPOINT_ID)).toHaveLength(1);
    expect(repliesTo(SEND_ID)).toHaveLength(1);
  });

  it('downloads an out file through the host and keeps the bytes the out line names', async () => {
    const bytes = Buffer.from('report bytes\n');
    writeFileSync(join(base, 'served.txt'), bytes);
    process.env.FAKE_SSH_FILE = join(base, 'served.txt');
    const path = `workers/${WORKER}/files/out/report.txt`;
    hostLines([
      { event: 'out', path, size: bytes.length, sha256: sha256Of(bytes) },
      state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(readFileSync(join(teamStateRoot(base, TEAM), path))).toEqual(bytes);
    expect(sentLines()).toContainEqual(expect.objectContaining({ event: 'stored', path }));
  });

  it('calls onFirstSync once, after the host has stored the leader files', async () => {
    connections(
      { lines: [state({ run: 1, alive: true, drained: false })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active, cancelled } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onFirstSync: () => { firstSyncs += 1; } });
    await until(() => firstSyncs === 1);
    expect(sentLines().some((line) => line !== 'input_ended' && line.event === 'file')).toBe(true);
    await until(() => active(PING_MS));
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active, cancelled);

    expect(await run).toBe(0);
    expect(firstSyncs).toBe(1);
  });

  it('ends by itself with untilDrained once the host has drained, and refuses a claim', async () => {
    hostLines([
      ...apiLines(1, API_ID, 'claim-task', { team_name: TEAM, task_id: '1', worker: WORKER }),
      state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock, untilDrained: true })).toBe(0);
    expect(replyEnvelope(API_ID)).toMatchObject({ ok: false, error: { code: 'op_not_allowed' } });
  });

  it('reports a lack of progress with untilDrained', async () => {
    hostLines([]);
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, untilDrained: true, timeoutMs: PROGRESS_MS });
    await until(() => active(PROGRESS_MS));
    expect(fire(PROGRESS_MS)).toBe(true);

    await expect(run).rejects.toMatchObject({ code: 'no_progress' });
  });

  it('reports each lost connection to onRetry before the pause that follows it', async () => {
    connections(
      { lines: [], exit: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active, cancelled } = manualClock();
    const retries: BridgeRetry[] = [];

    const run = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock,
      onRetry: (retry) => {
        retries.push(retry);
      },
    });
    await passRetryPause(fire, active, cancelled);

    expect(await run).toBe(0);
    expect(retries).toEqual([{ attempt: 1, delayMs: RETRY_MS, message: expect.stringContaining('ssh ended with exit code 1') }]);
  });

  it('closes the connection and its timers when the signal is aborted, and rejects with aborted', async () => {
    hostLines([state({ run: 1, alive: true, drained: false })]);
    const { clock, active, cancelled } = manualClock();
    const controller = new AbortController();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await until(() => active(PING_MS));
    controller.abort();

    await expect(run).rejects.toMatchObject({ code: 'aborted' });
    expect(active(PING_MS)).toBe(false);
    expect(active(SCAN_MS)).toBe(false);
    expect(cancelled(PING_MS)).toBe(true);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ state: 'reconnecting', last_error: 'the sync was stopped' });
  });

  it('nudges the agent once for each connection while a message waits, and not on the ticks between', async () => {
    writeWaitingMessage();
    connections(
      { lines: [state({ run: 1, alive: true, drained: false })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: true, drained: false })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active, cancelled } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    await scanUntil(fire, active, () => nudgeCount() === 1);
    fireScans(fire, 3);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active, cancelled);

    await scanUntil(fire, active, () => nudgeCount() === 2);
    fireScans(fire, 3);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active, cancelled);

    expect(await run).toBe(0);
    expect(nudgeCount()).toBe(2);
    expect(sentLines()).toContainEqual(expect.objectContaining({ event: 'nudge', text: expect.stringContaining('inbox.md') }));
  });
});
