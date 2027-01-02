/**
 * Tests of the leader's bridge. A fake ssh script first on PATH plays the host: it answers worker_probe, worker_state and worker_get,
 * and for worker_sync it plays one scripted connection per ssh start and logs what the leader sends. The clock is a manual one: a test
 * fires a timer by hand and never waits for a real interval. Each test runs with HOME, USERPROFILE and OMC_HOME in a temporary
 * directory; the tests that need a branch create a real git repository in it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { userSshHostsPath } from '../../lib/ssh-hosts.js';
import { getBranchName } from '../git-worktree.js';
import { fetchRemoteBranch } from '../remote-branch.js';
import { readRemoteLink, writeRemoteLink } from '../remote-link.js';
import { type BridgeClock, type BridgeRetry, syncRemoteWorker } from '../remote-bridge.js';
import { leaderFileMissing, leaderFilesFor } from '../remote-leader-files.js';
import { remoteWorkerId } from '../remote-protocol.js';
import { teamListMailbox, teamReadConfig } from '../team-ops.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';

vi.mock('../team-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../team-ops.js')>();
  return {
    ...actual,
    teamListMailbox: vi.fn(actual.teamListMailbox),
    teamReadConfig: vi.fn(actual.teamReadConfig),
  };
});
vi.mock('../remote-branch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../remote-branch.js')>();
  return { ...actual, fetchRemoteBranch: vi.fn(actual.fetchRemoteBranch) };
});

vi.mock('../remote-link.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../remote-link.js')>();
  return { ...actual, writeRemoteLink: vi.fn(actual.writeRemoteLink) };
});

vi.mock('../remote-leader-files.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../remote-leader-files.js')>();
  return { ...actual, leaderFileMissing: vi.fn(actual.leaderFileMissing), leaderFilesFor: vi.fn(actual.leaderFilesFor) };
});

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
  'FAKE_SSH_MISSING_HEAD',
  'OMC_WORKER_LAUNCH_ATTEMPT_ID',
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
const SECOND_SEND_ID = '3b1f7c2e-1111-4222-8333-444455559999';
const CHECKPOINT_ID = '3b1f7c2e-1111-4222-8333-444455558888';
/** A repository path of the host that does not exist on the leader. */
const HOST_ONLY_REPO = '/srv/omc-host-only/app';
const RETRY_MS = 1000;
const PING_MS = 15_000;
const SCAN_MS = 1_000;
/** The interval of the lease renewal, which also retries a held verdict. */
const LEASE_MS = 5 * 60_000;
const MESSAGE_ID = '3b1f7c2e-1111-4222-8333-444455550000';
const SECOND_MESSAGE_ID = '3b1f7c2e-1111-4222-8333-444455551111';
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
/** The stop signals of the syncs that a test starts with one. afterEach calls abort on the ones still open, before the directory of the test is removed. */
const stops: AbortController[] = [];

/** A stop signal for a sync of a test. It is registered, so afterEach aborts the sync when the test leaves it open. */
function stopSignal(): AbortController {
  const controller = new AbortController();
  stops.push(controller);
  return controller;
}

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
    const answered = value.event === 'file' || (value.event === 'gone' && !connection.silentGone);
    if (connection.echoStored && answered) {
      const rejected = value.event === 'gone' ? connection.goneRejected : undefined;
      process.stdout.write(JSON.stringify({ event: 'stored', path: value.path, sha256: value.sha256, rejected }) + '\n');
    }
    if (connection.exitOnPing && value.event === 'ping') process.exit(1);
    if (value.event === 'nudge' && connection.afterNudge) {
      process.stdout.write(connection.afterNudge.map((line) => line + '\n').join(''));
    }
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
    if (/[\\:]/.test(head.path)) {
      process.stdout.write(JSON.stringify({ event: 'error', code: 'bad_request', message: 'a file path must be relative' }) + '\n', () => process.exit(0));
      return;
    }
    if (head.kind === 'bundle' && process.env.FAKE_SSH_MISSING_HEAD !== undefined) {
      process.stdout.write(JSON.stringify({ event: 'file', missing: true, head: process.env.FAKE_SSH_MISSING_HEAD }) + '\n', () => process.exit(0));
      return;
    }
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
    if (head.op === 'worker_sync') log(pending.slice(0, end + 1));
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

/**
 * Waits until the bridge has lost its connection and set the pause of `delay` ms before the next one, then lets that pause pass.
 * The pause grows with each lost connection that is not followed by a stable one: the second loss waits RETRY_MS * 2.
 */
async function passRetryPause(fire: (ms: number) => boolean, active: (ms: number) => boolean, delay = RETRY_MS): Promise<void> {
  await until(() => !active(PING_MS) && active(delay));
  expect(fire(delay)).toBe(true);
}

/** Fires the scan tick of the open connection until `ready` holds. The scan is the tick that sends a nudge. */
async function scanUntil(fire: (ms: number) => boolean, active: (ms: number) => boolean, ready: () => boolean): Promise<void> {
  await until(() => {
    if (active(SCAN_MS)) fire(SCAN_MS);
    return ready();
  });
}

/** How many times the leader has read the mailbox of the worker. A nudge check reads it, and a nudge check runs with each scan. */
function mailboxReads(): number {
  return vi.mocked(teamListMailbox).mock.calls.length;
}

/** How many times the leader has read the team config. Each scan reads it once, before it checks for a nudge. */
function configReads(): number {
  return vi.mocked(teamReadConfig).mock.calls.length;
}

/** How many ssh connections of worker_sync the leader has opened. */
function syncStarts(): number {
  const path = join(base, 'count');
  return existsSync(path) ? Number(readFileSync(path, 'utf8')) : 0;
}

/** How many times the leader has fetched the branch of the worker, for any host head. */
function fetchCalls(): number {
  return vi.mocked(fetchRemoteBranch).mock.calls.length;
}

/** The stored lines the leader has sent for one wire path, in the order they were sent. Only the answers to the host's files are in the log. */
function storedLines(path: string): Array<Record<string, unknown>> {
  return sentLines().filter((line): line is Record<string, unknown> => line !== 'input_ended' && line.event === 'stored' && line.path === path);
}

/** The file lines the leader has sent for one wire path, in the order they were sent. The host's answers to them are not in the log. */
function sentFiles(path: string): Array<Record<string, unknown>> {
  return sentLines().filter((line): line is Record<string, unknown> => line !== 'input_ended' && line.event === 'file' && line.path === path);
}


/** The last_error that the leader's remote-link.json holds, read synchronously. Undefined while the file is missing. */
function linkLastError(): unknown {
  const path = join(teamStateRoot(base, TEAM), 'workers', WORKER, 'remote-link.json');
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { last_error: unknown }).last_error : undefined;
}

/** The remote-link.json of the worker, read synchronously. Undefined while the file is missing. */
function linkRecord(): Record<string, unknown> | undefined {
  const path = join(teamStateRoot(base, TEAM), 'workers', WORKER, 'remote-link.json');
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>) : undefined;
}

/** The text of the leader file that the leader sent to the host under one wire path, joined from its parts. */
function sentFileText(path: string): string {
  const parts: string[] = [];
  for (const line of sentLines()) {
    if (line !== 'input_ended' && line.event === 'file' && line.path === path) parts.push(Buffer.from(String(line.data), 'base64').toString('utf8'));
  }
  return parts.join('');
}

/** Records the leader's repository in the team config, as the team start does for a remote worker. */
function setLeaderCwd(path: string): void {
  const file = absPath(base, TeamPaths.config(TEAM));
  const config = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  config.leader_cwd = path;
  writeFileSync(file, JSON.stringify(config));
}

/** Writes the messages to the worker, none of them read yet. */
function writeWaitingMessages(ids: string[]): void {
  writeFileSync(join(teamStateRoot(base, TEAM), 'mailbox', `${WORKER}.json`), JSON.stringify({
    messages: ids.map((id, index) => ({
      message_id: id,
      from_worker: 'leader-fixed',
      to_worker: WORKER,
      body: index === 0 ? 'Start the next task' : 'Another task',
      created_at: new Date(START).toISOString(),
    })),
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
  /** The fake host does not answer the leader's gone lines, though it answers its files. */
  silentGone?: boolean;
  /** The reason the fake host gives for each gone line it answers: the file was not removed. */
  goneRejected?: string;
  /** The fake host ends the connection when the leader sends a ping. */
  exitOnPing?: boolean;
  /** The fake host writes these lines after each nudge the leader sends on the connection. */
  afterNudge?: object[];
}

/** The scripted connections, one per worker_sync start; the last one repeats. */
function connections(...list: Connection[]): void {
  writeFileSync(join(base, 'script.json'), JSON.stringify(list.map((entry) => ({
    ...entry,
    lines: entry.lines.map((line) => JSON.stringify(line)),
    afterNudge: entry.afterNudge?.map((line) => JSON.stringify(line)),
  }))));
}

/** A single connection with these host lines. */
function hostLines(lines: object[]): void {
  connections({ lines });
}

function state(fields: {
  run: number;
  launch_attempt_id?: string;
  alive: boolean;
  drained: boolean;
  head?: string;
  started?: true;
  error?: string;
  exit?: { code: number | null; reason: string };
}): object {
  return {
    event: 'state',
    launch_attempt_id: fields.launch_attempt_id ?? (fields.run > 0 ? ATTEMPT : ''),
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

/** The team API envelope the leader replied with for one request id, joined from all the parts of its first reply. */
function replyEnvelope(id: string): Record<string, unknown> {
  const parts = repliesTo(id);
  if (parts.length === 0) throw new Error(`the leader sent no reply to ${id}`);
  const count = Number(parts[0].parts);
  const bytes = Buffer.concat(parts.slice(0, count).map((part) => Buffer.from(String(part.data), 'base64')));
  return JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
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

/** Starts or ends the recovery of the worker in the team config: while it runs, the host's team API requests of the worker wait. */
function setRecovery(active: boolean): void {
  const path = absPath(base, TeamPaths.config(TEAM));
  const config = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  if (active) config.active_recovery = { worker_name: WORKER };
  else delete config.active_recovery;
  writeFileSync(path, JSON.stringify(config));
}

/** The inbox of the worker: the file the nudge names. */
function writeInbox(text: string): void {
  writeFileSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, 'inbox.md'), text);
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
 * head the host reports. Unless `leaderHoldsSecond` is false, the leader already holds `second` for the worker, as an earlier fetch leaves
 * it. Both commits are empty, so the worktree stays clean while the branch moves.
 */
function setupRepo(options: { leaderHoldsSecond?: boolean } = {}): { first: string; second: string } {
  const worktree = join(base, 'worktree');
  git(base, ['init', '-q']);
  git(base, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const branch = getBranchName(TEAM, WORKER);
  git(base, ['worktree', 'add', '-q', '-b', branch, worktree, 'HEAD']);
  const first = git(base, ['rev-parse', 'HEAD']);
  git(worktree, ['commit', '-q', '--allow-empty', '-m', 'worker work']);
  const second = git(worktree, ['rev-parse', 'HEAD']);
  git(base, ['update-ref', `refs/heads/${branch}`, first]);
  if (options.leaderHoldsSecond !== false) git(base, ['update-ref', `refs/omc/remote/${WORKER_ID}`, second]);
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
  process.env.FAKE_SSH_PROBE = JSON.stringify({ event: 'worker_probe', protocol: 2, omc_version: 'test', host_id: HOST_ID, base: null, warnings: [] });
  setWorkerState({});
  vi.mocked(teamListMailbox).mockClear();
  vi.mocked(teamReadConfig).mockReset();
  vi.mocked(fetchRemoteBranch).mockReset();
  vi.mocked(leaderFileMissing).mockReset();
  delete process.env.FAKE_SSH_FILE;
  delete process.env.FAKE_SSH_MISSING_HEAD;
  delete process.env.OMC_TEAM_REMOTE_HOME;
  delete process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID;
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
  for (const controller of stops.splice(0)) controller.abort();
  rmSync(base, { recursive: true, force: true });
});

/** Writes a file of the leader's team state: one the leader may send to the host. */
function leaderFile(path: string, text: string): void {
  const file = join(teamStateRoot(base, TEAM), path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** The lines the leader sent that remove a file on the host. */
function goneLines(): Array<Record<string, unknown>> {
  return sentLines().filter((line): line is Record<string, unknown> => line !== 'input_ended' && line.event === 'gone');
}

/** The remote.log of the worker, as text. */
function remoteLog(): string {
  const path = join(teamStateRoot(base, TEAM), 'workers', WORKER, 'remote.log');
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

/** Writes the remote-link.json of the worker, as an earlier sync left it. */
function writeLink(fields: Record<string, unknown>): void {
  leaderFile(`workers/${WORKER}/remote-link.json`, JSON.stringify({
    host: 'build',
    state: 'ended',
    since: new Date(START).toISOString(),
    launch_attempt_id: ATTEMPT,
    fetched_head: null,
    last_error: 'old failure',
    ...fields,
  }));
}

/** The bodies of the messages in the mailbox of the worker. */
async function messageBodies(): Promise<string[]> {
  return (await teamListMailbox(TEAM, WORKER, base)).map((message) => message.body ?? '');
}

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

  it('records started on the link once the host reports the agent started', async () => {
    hostLines([
      state({ run: 1, alive: true, drained: false }),
      state({ run: 1, alive: true, drained: false, started: true }),
      state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ state: 'ended', started: true });
  });

  it('keeps the exit reason of the agent as the last error of the ended link', async () => {
    hostLines([state({ run: 1, alive: false, drained: true, exit: { code: 1, reason: 'claude_directory_consent_required' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(1);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ state: 'ended', last_error: 'claude_directory_consent_required' });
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
    process.env.FAKE_SSH_PROBE = JSON.stringify({ event: 'worker_probe', protocol: 2, omc_version: 'test', host_id: 'another-host', base: null, warnings: [] });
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

  it('refuses a spec whose initial prompt is not text, before any connection', async () => {
    // The signal is already aborted: a spec that is accepted would end at once with aborted, and the test would fail in that case.
    const abort = stopSignal();
    abort.abort();
    const onRetry = vi.fn();
    const { clock } = manualClock();

    await expect(syncRemoteWorker(writeSpec({ initial_prompt: 5 }), { cwd: base, clock, signal: abort.signal, onRetry })).rejects.toMatchObject({
      code: 'bad_spec',
    });
    expect(onRetry).not.toHaveBeenCalled();
    expect(sentLines()).toEqual([]);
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
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    await passRetryPause(fire, active);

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
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    await passRetryPause(fire, active);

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
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    await passRetryPause(fire, active);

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

  it('fetches the worker branch into the leader repository when the spec names a path the leader does not have', async () => {
    const { second } = setupRepo();
    setLeaderCwd(base);
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false })], echoStored: true, exitOnPing: true },
      {
        lines: [
          ...fileLines(verdictPath, verdict),
          state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
        ],
      },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec({ repo: HOST_ONLY_REPO }), {
      cwd: base,
      clock,
      onFirstSync: () => {
        firstSyncs += 1;
      },
    });
    await until(() => firstSyncs === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(git(base, ['rev-parse', `refs/heads/${getBranchName(TEAM, WORKER)}`])).toBe(second);
    expect(existsSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, `verdict-1-${ATTEMPT}.json`))).toBe(true);
  });

  it('rewrites the leader repository path in the files it sends when the spec names a path the leader does not have', async () => {
    setLeaderCwd(base);
    writeInbox(`Work in ${join(base, 'worktree')} and commit there.`);
    connections(
      { lines: [state({ run: 1, alive: true, drained: false })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec({ repo: HOST_ONLY_REPO }), {
      cwd: base,
      clock,
      onFirstSync: () => {
        firstSyncs += 1;
      },
    });
    await until(() => firstSyncs === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(sentFileText(`workers/${WORKER}/inbox.md`)).toContain('Work in /home/build/repo/worktree and commit there.');
  });

  it('does not let a 60 KiB checkpoint block the next message', async () => {
    writeTask('in_progress');
    const checkpoint = { team_name: TEAM, task_id: '1', worker: WORKER, claim_token: TOKEN, task_version: 1, sequence: 1, resume_payload: 'x'.repeat(60 * 1024) };
    hostLines([
      ...apiLines(1, CHECKPOINT_ID, 'write-task-checkpoint', checkpoint),
      ...apiLines(2, SEND_ID, 'send-message', { team_name: TEAM, from_worker: WORKER, to_worker: WORKER, body: 'after checkpoint' }),
      state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(replyEnvelope(CHECKPOINT_ID)).toMatchObject({ ok: true });
    expect(replyEnvelope(SEND_ID)).toMatchObject({ ok: true });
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

  it('refuses an out file whose name has a colon, and still stores the verdict that comes with it', async () => {
    const { second } = setupRepo();
    const bytes = Buffer.from('report bytes\n');
    writeFileSync(join(base, 'served.txt'), bytes);
    process.env.FAKE_SSH_FILE = join(base, 'served.txt');
    const badPath = `workers/${WORKER}/files/out/report-03:00.md`;
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      { event: 'out', path: badPath, size: bytes.length, sha256: sha256Of(bytes) },
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(sentLines()).toContainEqual(expect.objectContaining({ event: 'stored', path: badPath, rejected: expect.any(String) }));
    expect(existsSync(join(teamStateRoot(base, TEAM), badPath))).toBe(false);
    expect(sentLines()).toContainEqual(expect.objectContaining({ event: 'stored', path: verdictPath }));
    expect(existsSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, `verdict-1-${ATTEMPT}.json`))).toBe(true);
  });

  it('calls onFirstSync once, after the host has stored the leader files', async () => {
    connections(
      { lines: [state({ run: 1, alive: true, drained: false })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onFirstSync: () => { firstSyncs += 1; } });
    await until(() => firstSyncs === 1);
    expect(sentLines().some((line) => line !== 'input_ended' && line.event === 'file')).toBe(true);
    await until(() => active(PING_MS));
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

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
    expect(linkRecord()).toMatchObject({ state: 'ended' });
  });

  it('reports each lost connection to onRetry before the pause that follows it', async () => {
    connections(
      { lines: [], exit: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    const retries: BridgeRetry[] = [];

    const run = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock,
      onRetry: (retry) => {
        retries.push(retry);
      },
    });
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(retries).toEqual([{ attempt: 1, delayMs: RETRY_MS, message: expect.stringContaining('ssh ended with exit code 1') }]);
  });

  it('rejects the sync before any start on the host when the link record cannot be written', async () => {
    hostLines([state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock } = manualClock();
    // A directory where the record goes makes every write of the record fail.
    mkdirSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, 'remote-link.json'));

    await expect(syncRemoteWorker(writeSpec(), { cwd: base, clock })).rejects.toThrow();
    expect(syncStarts()).toBe(0);
  });

  it('closes the connection and its timers when the signal is aborted, and rejects with aborted', async () => {
    hostLines([state({ run: 1, alive: true, drained: false })]);
    const { clock, active, cancelled } = manualClock();
    const controller = stopSignal();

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
    writeWaitingMessages([MESSAGE_ID]);
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    await scanUntil(fire, active, () => nudgeCount() === 1);
    const readsAfterNudge = mailboxReads();
    await scanUntil(fire, active, () => mailboxReads() >= readsAfterNudge + 3);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    await scanUntil(fire, active, () => nudgeCount() === 2);
    const readsAfterSecond = mailboxReads();
    await scanUntil(fire, active, () => mailboxReads() >= readsAfterSecond + 3);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active, RETRY_MS * 2);

    expect(await run).toBe(0);
    expect(nudgeCount()).toBe(2);
    expect(sentLines()).toContainEqual(expect.objectContaining({ event: 'nudge', text: expect.stringContaining(`mailbox/${WORKER}.json`) }));
  });

  it('announces a message that arrives while the inbox stays the same', async () => {
    writeWaitingMessages([MESSAGE_ID]);
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    await scanUntil(fire, active, () => nudgeCount() === 1);
    writeWaitingMessages([MESSAGE_ID, SECOND_MESSAGE_ID]);
    await scanUntil(fire, active, () => nudgeCount() === 2);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
  });

  it('announces an inbox change made while the link was down, even with no message waiting', async () => {
    writeInbox('first version');
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onFirstSync: () => { firstSyncs += 1; } });
    await until(() => firstSyncs === 1);
    const readsAtFirstSync = mailboxReads();
    await scanUntil(fire, active, () => mailboxReads() > readsAtFirstSync);
    expect(nudgeCount()).toBe(0);
    writeInbox('second version');
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    await scanUntil(fire, active, () => nudgeCount() === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active, RETRY_MS * 2);

    expect(await run).toBe(0);
    expect(nudgeCount()).toBe(1);
  });

  it('nudges nothing before the agent has started, and about the mailbox once it has', async () => {
    writeWaitingMessages([MESSAGE_ID]);
    connections(
      { lines: [state({ run: 1, alive: true, drained: false })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock,
      onFirstSync: () => {
        firstSyncs += 1;
      },
    });
    await until(() => firstSyncs === 1);
    const scansBefore = configReads();
    await scanUntil(fire, active, () => configReads() >= scansBefore + 2);
    expect(nudgeCount()).toBe(0);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    await scanUntil(fire, active, () => nudgeCount() === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active, RETRY_MS * 2);

    expect(await run).toBe(0);
    expect(nudgeCount()).toBe(1);
    expect(sentLines()).toContainEqual(expect.objectContaining({ event: 'nudge', text: expect.stringContaining(`mailbox/${WORKER}.json`) }));
  });

  it('announces an inbox change made between the first sync and the start of the agent', async () => {
    writeInbox('first version');
    connections(
      { lines: [state({ run: 1, alive: true, drained: false })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock,
      onFirstSync: () => {
        firstSyncs += 1;
      },
    });
    await until(() => firstSyncs === 1);
    writeInbox('second version');
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    await scanUntil(fire, active, () => nudgeCount() === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active, RETRY_MS * 2);

    expect(await run).toBe(0);
    expect(nudgeCount()).toBe(1);
  });

  it('announces an inbox change once across three connections, when the host answers the nudge', async () => {
    writeInbox('first version');
    connections(
      {
        lines: [state({ run: 1, alive: true, drained: false, started: true })],
        echoStored: true,
        exitOnPing: true,
        afterNudge: [state({ run: 1, alive: true, drained: false, started: true, error: 'answered' })],
      },
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock,
      onFirstSync: () => {
        firstSyncs += 1;
      },
    });
    await until(() => firstSyncs === 1);
    writeInbox('second version');
    await scanUntil(fire, active, () => nudgeCount() === 1);
    await until(() => linkLastError() === 'answered');
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    const readsBefore = mailboxReads();
    await scanUntil(fire, active, () => mailboxReads() >= readsBefore + 2);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active, RETRY_MS * 2);

    expect(await run).toBe(0);
    expect(nudgeCount()).toBe(1);
  });

  it('announces an inbox change again when the connection is lost before the host answers the nudge', async () => {
    writeInbox('first version');
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock,
      onFirstSync: () => {
        firstSyncs += 1;
      },
    });
    await until(() => firstSyncs === 1);
    writeInbox('second version');
    await scanUntil(fire, active, () => nudgeCount() === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    await scanUntil(fire, active, () => nudgeCount() === 2);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active, RETRY_MS * 2);

    expect(await run).toBe(0);
    expect(nudgeCount()).toBe(2);
  });

  it('sends no inbox nudge to a new bridge that takes over a live agent with an unchanged inbox', async () => {
    writeInbox('first version');
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true },
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true },
    );
    const previousClock = manualClock();
    const previousAbort = stopSignal();
    let previousSyncs = 0;

    const previous = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock: previousClock.clock,
      signal: previousAbort.signal,
      onFirstSync: () => {
        previousSyncs += 1;
      },
    });
    await until(() => previousSyncs === 1);
    previousAbort.abort();
    await expect(previous).rejects.toMatchObject({ code: 'aborted' });

    const { clock, fire, active } = manualClock();
    const abort = stopSignal();
    let firstSyncs = 0;
    const run = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock,
      signal: abort.signal,
      onFirstSync: () => {
        firstSyncs += 1;
      },
    });
    await until(() => firstSyncs === 1);
    const readsBefore = mailboxReads();
    await scanUntil(fire, active, () => mailboxReads() >= readsBefore + 2);
    abort.abort();

    await expect(run).rejects.toMatchObject({ code: 'aborted' });
    expect(nudgeCount()).toBe(0);
  });

  it('does not end a panel on a run that ended before the panel launched its own', async () => {
    hostLines([
      state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
      state({ run: 2, launch_attempt_id: 'attempt-2', alive: false, drained: true, exit: { code: 5, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock, launchAttemptId: 'attempt-2' })).toBe(5);
  });

  it('ends a panel on the drained run of an agent it found alive under an older attempt', async () => {
    const older = 'attempt-older';
    hostLines([
      state({ run: 1, launch_attempt_id: older, alive: true, drained: false }),
      state({ run: 1, launch_attempt_id: older, alive: false, drained: true, exit: { code: 4, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock, adoptedRun: () => ({ run: 1, attempt: older }) })).toBe(4);
  });

  it('ends a panel started with an expected attempt on the drained run it found alive', async () => {
    const older = 'attempt-older';
    hostLines([
      state({ run: 1, launch_attempt_id: older, alive: true, drained: false }),
      state({ run: 1, launch_attempt_id: older, alive: false, drained: true, exit: { code: 4, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(
      await syncRemoteWorker(writeSpec({ expect_attempt_id: older }), { cwd: base, clock, adoptedRun: () => ({ run: 1, attempt: older }) }),
    ).toBe(4);
  });

  it('keeps the run it found alive on a lost connection, and ends on its drained run on the next one', async () => {
    const older = 'attempt-older';
    connections(
      { lines: [state({ run: 1, launch_attempt_id: older, alive: true, drained: false })], exit: true },
      { lines: [state({ run: 1, launch_attempt_id: older, alive: false, drained: true, exit: { code: 4, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, adoptedRun: () => ({ run: 1, attempt: older }) });
    await passRetryPause(fire, active);

    expect(await run).toBe(4);
  });

  it('does not end a panel on a drained run of an attempt it saw alive under another run number', async () => {
    const older = 'attempt-older';
    hostLines([
      state({ run: 1, launch_attempt_id: older, alive: true, drained: false }),
      state({ run: 2, launch_attempt_id: older, alive: false, drained: true, exit: { code: 6, reason: 'agent_exited' } }),
      state({ run: 3, alive: false, drained: true, exit: { code: 7, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock, adoptedRun: () => ({ run: 1, attempt: older }) })).toBe(7);
  });

  it('does not end a panel on the run of an older attempt that it did not adopt, though it saw that run alive', async () => {
    const older = 'attempt-older';
    hostLines([
      state({ run: 1, launch_attempt_id: older, alive: true, drained: false }),
      state({ run: 1, launch_attempt_id: older, alive: false, drained: true, exit: { code: 4, reason: 'agent_exited' } }),
      state({ run: 2, alive: true, drained: false }),
      state({ run: 2, alive: false, drained: true, exit: { code: 7, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(7);
  });

  it('records started on the link of an own run that has already ended', async () => {
    hostLines([state({ run: 1, alive: false, drained: true, started: true, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ state: 'ended', started: true });
  });

  it('records started on the link of an adopted run only once the panel has adopted it', async () => {
    const older = 'attempt-older';
    let adopted: { run: number; attempt: string } | undefined;
    connections(
      { lines: [state({ run: 1, launch_attempt_id: older, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      {
        lines: [
          state({ run: 1, launch_attempt_id: older, alive: true, drained: false, started: true }),
          state({ run: 1, launch_attempt_id: older, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
        ],
      },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock,
      adoptedRun: () => adopted,
      onFirstSync: () => {
        firstSyncs += 1;
        adopted = { run: 1, attempt: older };
      },
    });
    await until(() => linkRecord()?.state === 'connected');
    expect(linkRecord()?.started).toBeUndefined();
    await until(() => firstSyncs === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ state: 'ended', started: true });
  });

  it('announces the inbox once to an agent the panel adopts, when the spec names no expected attempt', async () => {
    writeInbox('first version');
    const older = 'attempt-older';
    let adopted: { run: number; attempt: string } | undefined;
    connections(
      { lines: [state({ run: 1, launch_attempt_id: older, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      {
        lines: [state({ run: 1, launch_attempt_id: older, alive: true, drained: false, started: true })],
        echoStored: true,
        exitOnPing: true,
        afterNudge: [state({ run: 1, launch_attempt_id: older, alive: true, drained: false, started: true })],
      },
      { lines: [state({ run: 1, launch_attempt_id: older, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock,
      adoptedRun: () => adopted,
      onFirstSync: () => {
        firstSyncs += 1;
        adopted = { run: 1, attempt: older };
      },
    });
    await until(() => firstSyncs === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    await scanUntil(fire, active, () => nudgeCount() === 1);
    const reads = mailboxReads();
    await scanUntil(fire, active, () => mailboxReads() >= reads + 3);
    expect(nudgeCount()).toBe(1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active, RETRY_MS * 2);

    expect(await run).toBe(0);
    expect(nudgeCount()).toBe(1);
  });

  it('sends no inbox nudge to an agent the panel adopts when the spec names its expected attempt', async () => {
    writeInbox('first version');
    const older = 'attempt-older';
    let adopted: { run: number; attempt: string } | undefined;
    connections(
      { lines: [state({ run: 1, launch_attempt_id: older, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, launch_attempt_id: older, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, launch_attempt_id: older, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec({ expect_attempt_id: older }), {
      cwd: base,
      clock,
      adoptedRun: () => adopted,
      onFirstSync: () => {
        firstSyncs += 1;
        adopted = { run: 1, attempt: older };
      },
    });
    await until(() => firstSyncs === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    const readsBefore = mailboxReads();
    await scanUntil(fire, active, () => mailboxReads() >= readsBefore + 2);
    expect(nudgeCount()).toBe(0);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active, RETRY_MS * 2);

    expect(await run).toBe(0);
    expect(nudgeCount()).toBe(0);
  });

  it('calls onConnected after the first state of each connection', async () => {
    connections(
      { lines: [state({ run: 1, alive: true, drained: false })], exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let connected = 0;

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onConnected: () => { connected += 1; } });
    await until(() => connected === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(connected).toBe(2);
  });

  it('holds a deferred team request and the ones behind it, and applies them in seq order after the recovery', async () => {
    setRecovery(true);
    const first = { team_name: TEAM, from_worker: WORKER, to_worker: WORKER, body: 'first' };
    const second = { team_name: TEAM, from_worker: WORKER, to_worker: WORKER, body: 'second' };
    connections(
      {
        lines: [
          ...apiLines(1, SEND_ID, 'send-message', first),
          ...apiLines(2, SECOND_SEND_ID, 'send-message', second),
          state({ run: 1, alive: true, drained: false }),
        ],
        echoStored: true,
        exitOnPing: true,
      },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onFirstSync: () => { firstSyncs += 1; } });
    await until(() => firstSyncs === 1);
    expect(repliesTo(SEND_ID)).toHaveLength(0);
    expect(repliesTo(SECOND_SEND_ID)).toHaveLength(0);

    setRecovery(false);
    await scanUntil(fire, active, () => repliesTo(SECOND_SEND_ID).length === 1);
    const replyOrder = sentLines().flatMap((line) => (line !== 'input_ended' && line.event === 'reply' ? [line.id] : []));
    expect(replyOrder).toEqual([SEND_ID, SECOND_SEND_ID]);
    expect(replyEnvelope(SEND_ID)).toMatchObject({ ok: true });
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect((await teamListMailbox(TEAM, WORKER, base)).filter((message) => message.body === 'first')).toHaveLength(1);
  });

  it('ends on a superseded line at once, ahead of a slow step that waits in the queue', async () => {
    const bytes = Buffer.from('slow bytes\n');
    writeFileSync(join(base, 'served.txt'), bytes);
    process.env.FAKE_SSH_FILE = join(base, 'served.txt');
    const path = `workers/${WORKER}/files/out/slow.txt`;
    connections({
      lines: [
        state({ run: 1, alive: true, drained: false }),
        { event: 'out', path, size: bytes.length, sha256: sha256Of(bytes) },
        { event: 'superseded' },
      ],
      exit: true,
    });
    const { clock } = manualClock();
    const retries: BridgeRetry[] = [];

    await expect(
      syncRemoteWorker(writeSpec(), {
        cwd: base,
        clock,
        onRetry: (retry) => {
          retries.push(retry);
        },
      }),
    ).rejects.toMatchObject({ code: 'superseded' });
    expect(retries).toEqual([]);
  });

  it('answers a refused completion from another branch, and keeps the sync while the agent lives', async () => {
    const message = 'the worker works on another branch on the host';
    const fetched = 'e'.repeat(40);
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_branch_switched', message } })
      .mockResolvedValueOnce({ fetched_head: fetched });
    writeTask('in_progress');
    setWorkerState({ head: 'c'.repeat(40) });
    const args = { team_name: TEAM, task_id: '1', from: 'in_progress', to: 'completed', claim_token: TOKEN };
    hostLines([
      ...apiLines(1, API_ID, 'transition-task-status', args),
      state({ run: 1, alive: true, drained: false }),
      ...apiLines(2, SECOND_SEND_ID, 'transition-task-status', args),
      state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(replyEnvelope(API_ID)).toMatchObject({
      ok: false,
      error: { code: 'remote_branch_switched', message: `${message}. Then run the same command again.` },
    });
    expect(replyEnvelope(SECOND_SEND_ID)).toMatchObject({ ok: true });
    expect(taskStatus()).toBe('completed');
  });

  it('ends a drained run on the brought back branch, though the branch was switched while the agent lived', async () => {
    const message = 'the worker works on another branch on the host';
    const head = 'c'.repeat(40);
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_branch_switched', message } })
      .mockResolvedValueOnce({ fetched_head: head });
    writeTask('in_progress');
    setWorkerState({ head });
    const args = { team_name: TEAM, task_id: '1', from: 'in_progress', to: 'completed', claim_token: TOKEN };
    hostLines([
      ...apiLines(1, API_ID, 'transition-task-status', args),
      state({ run: 1, alive: true, drained: false }),
      state({ run: 1, alive: false, drained: true, head, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(replyEnvelope(API_ID)).toMatchObject({
      ok: false,
      error: { code: 'remote_branch_switched', message: `${message}. Then run the same command again.` },
    });
  });

  it('retries a refused completion with the head of the host\'s last state once the copy is fixed, and holds nothing after the branch moves', async () => {
    // The completion checks the head of worker_state; the retry checks the head of the host's last state line. They differ, to tell them apart.
    const workerHead = 'd'.repeat(40);
    const head = 'c'.repeat(40);
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValueOnce({ fetched_head: head });
    writeTask('in_progress');
    setWorkerState({ head: workerHead });
    const args = { team_name: TEAM, task_id: '1', from: 'in_progress', to: 'completed', claim_token: TOKEN };
    connections({ lines: [state({ run: 1, alive: true, drained: false, head }), ...apiLines(1, API_ID, 'transition-task-status', args)] });
    const controller = stopSignal();
    const { clock, fire } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await until(() => repliesTo(API_ID).length === 1);
    expect(replyEnvelope(API_ID)).toMatchObject({
      ok: false,
      error: { code: 'remote_merge_failed', message: 'the merge failed. Then run the same command again.' },
    });
    expect(taskStatus()).toBe('in_progress');
    expect(linkRecord()).toMatchObject({ state: 'connected', last_error: 'the merge failed', held: 'the merge failed' });

    // The copy is fixed: the lease renewal fetches the branch again, with the head of the host's last state.
    expect(fire(LEASE_MS)).toBe(true);
    await until(() => fetchCalls() === 2);
    expect(vi.mocked(fetchRemoteBranch).mock.calls[0][1]).toBe(workerHead);
    expect(vi.mocked(fetchRemoteBranch).mock.calls[1][1]).toBe(head);
    await until(() => linkRecord()?.last_error === null);
    expect(linkRecord()).not.toHaveProperty('held');

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('ends the sync with remote_branch_switched and does not store the verdict it names', async () => {
    const message = 'the worker works on another branch on the host';
    vi.mocked(fetchRemoteBranch).mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_branch_switched', message } });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: 'c'.repeat(40), exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    await expect(syncRemoteWorker(writeSpec(), { cwd: base, clock })).rejects.toMatchObject({ code: 'remote_branch_switched' });
    expect(existsSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, `verdict-1-${ATTEMPT}.json`))).toBe(false);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ last_error: message });
  });

  it('refuses a completion again after the history was rewritten: the head is not taken as fetched', async () => {
    const { second } = setupRepo();
    git(join(base, 'worktree'), ['commit', '-q', '--allow-empty', '-m', 'leader commit']);
    writeTask('in_progress');
    setWorkerState({ head: second });
    const args = { team_name: TEAM, task_id: '1', from: 'in_progress', to: 'completed', claim_token: TOKEN };
    hostLines([
      ...apiLines(1, API_ID, 'transition-task-status', args),
      ...apiLines(2, SEND_ID, 'transition-task-status', args),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(replyEnvelope(API_ID)).toMatchObject({ ok: false });
    expect(replyEnvelope(SEND_ID)).toMatchObject({ ok: false });
    expect(taskStatus()).toBe('in_progress');
  });

  it('keeps counting the lost connections while a connection drops after its first state', async () => {
    connections(
      { lines: [], exit: true },
      { lines: [state({ run: 1, alive: true, drained: false })], exit: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    const retries: BridgeRetry[] = [];

    const run = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock,
      onRetry: (retry) => {
        retries.push(retry);
      },
    });
    await passRetryPause(fire, active);
    await until(() => active(RETRY_MS * 2));
    expect(fire(RETRY_MS * 2)).toBe(true);

    expect(await run).toBe(0);
    expect(retries.map((retry) => retry.delayMs)).toEqual([RETRY_MS, RETRY_MS * 2]);
  });

  it('retries a host error that is not a refusal', async () => {
    connections(
      { lines: [{ event: 'error', code: 'internal', message: 'the host hiccupped' }] },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    const retries: BridgeRetry[] = [];

    const run = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock,
      onRetry: (retry) => {
        retries.push(retry);
      },
    });
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(retries).toEqual([{ attempt: 1, delayMs: RETRY_MS, message: 'the host hiccupped' }]);
  });

  it('ends on a host error that refuses the sync', async () => {
    hostLines([{ event: 'error', code: 'bad_request', message: 'the sync request is malformed' }]);
    const { clock } = manualClock();

    await expect(syncRemoteWorker(writeSpec(), { cwd: base, clock })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('ends on a worker_not_found host error without a retry', async () => {
    hostLines([{ event: 'error', code: 'worker_not_found', message: 'no worker of this grant has that id' }]);
    const { clock } = manualClock();
    const onRetry = vi.fn();

    await expect(syncRemoteWorker(writeSpec(), { cwd: base, clock, onRetry })).rejects.toMatchObject({ code: 'worker_not_found' });
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('keeps the host time of a file when the leader clock has moved since the host state arrived', async () => {
    const heartbeat = `workers/${WORKER}/heartbeat.json`;
    const turnAt = new Date(START + 30_000).toISOString();
    connections(
      {
        lines: [state({ run: 1, alive: true, drained: false, started: true })],
        echoStored: true,
        exitOnPing: true,
        afterNudge: fileLines(heartbeat, Buffer.from(JSON.stringify({ pid: 7, last_turn_at: turnAt, turn_count: 1, alive: true }))),
      },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onFirstSync: () => { firstSyncs += 1; } });
    await until(() => firstSyncs === 1);
    // The leader's clock moves on, while the host's state line stays the one of the start.
    await scanUntil(fire, active, () => clock.now() >= START + 30_000);
    writeWaitingMessages([MESSAGE_ID]);
    await scanUntil(fire, active, () => existsSync(join(teamStateRoot(base, TEAM), heartbeat)));
    expect(JSON.parse(readFileSync(join(teamStateRoot(base, TEAM), heartbeat), 'utf8'))).toMatchObject({ last_turn_at: turnAt });
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
  });

  it('sends one gone line for a leader file removed after it was sent, none for a start file or a task moved to another worker', async () => {
    const file = `workers/${WORKER}/files/in/a.txt`;
    const ready = `workers/${WORKER}/.ready`;
    const task = 'tasks/task-1.json';
    // A whole task record: the lease renewal of each connection reads every task, and a record it refuses drops the connection.
    const taskOwnedBy = (owner: string): string => JSON.stringify({
      id: '1',
      subject: 'bridge task',
      description: 'a task that moves to another worker',
      status: 'in_progress',
      owner,
      created_at: new Date(START).toISOString(),
    });
    leaderFile(file, 'a');
    leaderFile(ready, '');
    leaderFile(task, taskOwnedBy(WORKER));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })], echoStored: true },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onFirstSync: () => { firstSyncs += 1; } });
    await until(() => firstSyncs === 1);
    expect(JSON.parse(sentFileText(task))).toMatchObject({ id: '1', owner: WORKER });
    const root = teamStateRoot(base, TEAM);
    rmSync(join(root, file));
    rmSync(join(root, ready));
    leaderFile(task, taskOwnedBy('worker-2'));
    await scanUntil(fire, active, () => goneLines().length === 1);
    // The leader sends a nudge only once no file waits for its answer, so the nudge shows that the stored answer to the gone line is handled.
    writeWaitingMessages([MESSAGE_ID]);
    await scanUntil(fire, active, () => nudgeCount() === 1);
    expect(goneLines()).toEqual([{ event: 'gone', path: file }]);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(goneLines()).toEqual([{ event: 'gone', path: file }]);
  });

  it('sends a gone line again on a new connection when the host has not answered the first one', async () => {
    const file = `workers/${WORKER}/files/in/a.txt`;
    leaderFile(file, 'a');
    // The second connection answers its gone line and then ends the run. Ending the run, not a ping, keeps the test free of a race with
    // the host's answer: a third connection would send the gone line again if the answer had not been handled yet.
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, silentGone: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })], echoStored: true },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onFirstSync: () => { firstSyncs += 1; } });
    await until(() => firstSyncs === 1);
    rmSync(join(teamStateRoot(base, TEAM), file));
    await scanUntil(fire, active, () => goneLines().length === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(goneLines()).toHaveLength(2);
  });

  it('applies no held team request after the sync has ended', async () => {
    setRecovery(true);
    const first = { team_name: TEAM, from_worker: WORKER, to_worker: WORKER, body: 'first' };
    const second = { team_name: TEAM, from_worker: WORKER, to_worker: WORKER, body: 'second' };
    connections({
      lines: [
        ...apiLines(1, SEND_ID, 'send-message', first),
        ...apiLines(2, SECOND_SEND_ID, 'send-message', second),
        state({ run: 1, alive: true, drained: false }),
      ],
      echoStored: true,
      exitOnPing: true,
    });
    const controller = stopSignal();
    const { clock, fire } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal, onFirstSync: () => { firstSyncs += 1; } });
    await until(() => firstSyncs === 1);
    setRecovery(false);
    // The sync ends while the first request is applied: the leader's config read is the first step of that request.
    const actual = await vi.importActual<typeof import('../team-ops.js')>('../team-ops.js');
    vi.mocked(teamReadConfig).mockImplementationOnce(async (team, cwd) => {
      controller.abort();
      return actual.teamReadConfig(team, cwd);
    });
    const scansBefore = vi.mocked(leaderFilesFor).mock.calls.length;
    expect(fire(SCAN_MS)).toBe(true);

    await expect(run).rejects.toMatchObject({ code: 'aborted' });
    await vi.waitFor(async () => expect(await messageBodies()).toContain('first'), { timeout: 10_000 });
    // A held request that is wrongly applied comes after the first one, and no event marks that it did not come. The scan that drains the requests
    // reads the leader files only after the drain has ended, so that read marks the end: a request the drain applied is written by then.
    await until(() => vi.mocked(leaderFilesFor).mock.calls.length > scansBefore);
    expect(await messageBodies()).not.toContain('second');
  });

  it('keeps the connection and holds a verdict whose branch merge failed, while the panel works', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    const mail = { team_name: TEAM, from_worker: WORKER, to_worker: WORKER, body: 'sent while the verdict waits' };
    connections({
      lines: [
        state({ run: 1, alive: true, drained: false, head: second }),
        ...fileLines(verdictPath, verdict),
        ...apiLines(1, SEND_ID, 'send-message', mail),
      ],
    });
    const controller = stopSignal();
    const { clock, fire, active } = manualClock();
    const onRetry = vi.fn();
    const onHeld = vi.fn();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal, onRetry, onHeld });
    await until(() => fetchCalls() === 1 && onHeld.mock.calls.length === 1 && linkRecord()?.last_error === 'the merge failed');
    expect(onHeld).toHaveBeenCalledWith(expect.stringContaining('the merge failed'));
    expect(onHeld).toHaveBeenCalledWith(expect.stringContaining('tries again by itself'));
    expect(linkRecord()).toMatchObject({ state: 'connected', last_error: 'the merge failed', held: 'the merge failed' });
    // The request comes after the verdict in the host's lines, so its reply shows that the verdict has been handled: it was held, not stored.
    await until(() => repliesTo(SEND_ID).length === 1);
    expect(replyEnvelope(SEND_ID)).toMatchObject({ ok: true });
    expect(await messageBodies()).toContain('sent while the verdict waits');
    const duringPath = `workers/${WORKER}/files/in/during.txt`;
    leaderFile(duringPath, 'during the hold');
    await scanUntil(fire, active, () => sentLines().some((line) => line !== 'input_ended' && line.event === 'file' && line.path === duringPath));

    expect(storedLines(verdictPath)).toHaveLength(0);
    expect(existsSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, `verdict-1-${ATTEMPT}.json`))).toBe(false);
    expect(onRetry).not.toHaveBeenCalled();
    expect(syncStarts()).toBe(1);
    expect(fetchCalls()).toBe(1);

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('retries a held verdict on the lease interval, not on each scan, and stores it once its branch is fetched at the newest head', async () => {
    const { second } = setupRepo();
    // The newest head continues the held one: the host committed on top of it before the lease renewal.
    const third = git(base, ['commit-tree', `${second}^{tree}`, '-p', second, '-m', 'more work']);
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValueOnce({ fetched_head: third })
      .mockResolvedValueOnce({ fetched_head: third });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    connections(
      {
        lines: [
          state({ run: 1, alive: true, drained: false, head: second }),
          ...fileLines(verdictPath, verdict),
          state({ run: 1, alive: true, drained: false, head: third }),
        ],
        exitOnPing: true,
      },
      { lines: [state({ run: 1, alive: false, drained: true, head: third, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    await until(() => fetchCalls() === 1 && linkRecord()?.last_error === 'the merge failed');
    const reads = configReads();
    await scanUntil(fire, active, () => configReads() >= reads + 3);
    expect(fetchCalls()).toBe(1);

    expect(fire(LEASE_MS)).toBe(true);
    await until(() => storedLines(verdictPath).length === 1);
    // The retry fetches the newest head of the host, not the one the verdict was held at.
    expect(fetchCalls()).toBe(2);
    expect(vi.mocked(fetchRemoteBranch).mock.calls[1][1]).toBe(third);
    const [stored] = storedLines(verdictPath);
    expect(stored).toEqual(expect.objectContaining({ event: 'stored', path: verdictPath, sha256: sha256Of(verdict) }));
    expect(stored).not.toHaveProperty('rejected');
    expect(existsSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, `verdict-1-${ATTEMPT}.json`))).toBe(true);
    await until(() => linkRecord()?.last_error === null);
    expect(linkRecord()).toMatchObject({ state: 'connected' });

    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);
    expect(await run).toBe(0);
    expect(storedLines(verdictPath)).toHaveLength(1);
  });

  it('keeps a verdict whose branch merge failed once, and stores it on the next connection', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, head: second }), ...fileLines(verdictPath, verdict)], exitOnPing: true },
      {
        lines: [
          state({ run: 1, alive: true, drained: false, head: second }),
          ...fileLines(verdictPath, verdict),
          state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
        ],
      },
    );
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    await until(() => fetchCalls() === 1 && linkRecord()?.last_error === 'the merge failed');
    expect(storedLines(verdictPath)).toHaveLength(0);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    const stored = storedLines(verdictPath);
    expect(stored).toEqual([expect.objectContaining({ event: 'stored', path: verdictPath, sha256: sha256Of(verdict) })]);
    expect(stored[0]).not.toHaveProperty('rejected');
    expect(existsSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, `verdict-1-${ATTEMPT}.json`))).toBe(true);
    expect(linkRecord()).toMatchObject({ state: 'ended', last_error: null });
  });

  it('holds a verdict whose history was rewritten while it waited, also when the host sends it again, and stores only a new verdict', async () => {
    const { first, second } = setupRepo();
    // The amended commit has the commit before the held one as its parent, so the held head is not one of its ancestors.
    const amended = git(base, ['commit-tree', `${second}^{tree}`, '-p', first, '-m', 'amended work']);
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValueOnce({ fetched_head: amended })
      .mockResolvedValueOnce({ fetched_head: amended })
      .mockResolvedValueOnce({ fetched_head: amended });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    const replaced = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done again', findings: [] }));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, head: second }), ...fileLines(verdictPath, verdict)], exitOnPing: true },
      { lines: [state({ run: 1, alive: true, drained: false, head: amended }), ...fileLines(verdictPath, verdict)], exitOnPing: true },
      {
        lines: [
          state({ run: 1, alive: true, drained: false, head: amended }),
          ...fileLines(verdictPath, replaced),
          state({ run: 1, alive: false, drained: true, head: amended, exit: { code: 0, reason: 'agent_exited' } }),
        ],
      },
    );
    const { clock, fire, active } = manualClock();
    const onHeld = vi.fn();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onHeld });
    await until(() => onHeld.mock.calls.length === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    // The host sends the same bytes with the amended head: they stay held with the reason, and nothing is stored or answered.
    await until(() => onHeld.mock.calls.length === 2);
    expect(onHeld).toHaveBeenLastCalledWith(expect.stringContaining('history was rewritten'));
    expect(linkRecord()).toMatchObject({ held: expect.stringContaining('history was rewritten') });
    expect(storedLines(verdictPath)).toHaveLength(0);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active, RETRY_MS * 2);

    // A new verdict of the agent replaces the held one, and is stored at the amended head.
    expect(await run).toBe(0);
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ event: 'stored', path: verdictPath, sha256: sha256Of(replaced) })]);
    expect(linkRecord()).toMatchObject({ state: 'ended', last_error: null });
  });

  it('keeps a held verdict across a restart of the panel, and judges the same bytes against the head it was held at', async () => {
    const { first, second } = setupRepo();
    // The amended commit has the commit before the held one as its parent, so the held head is not one of its ancestors.
    const amended = git(base, ['commit-tree', `${second}^{tree}`, '-p', first, '-m', 'amended work']);
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValueOnce({ fetched_head: amended })
      .mockResolvedValueOnce({ fetched_head: amended })
      .mockResolvedValueOnce({ fetched_head: amended });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    const replaced = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done again', findings: [] }));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, head: second }), ...fileLines(verdictPath, verdict)] },
      { lines: [state({ run: 1, alive: true, drained: false, head: amended }), ...fileLines(verdictPath, verdict)] },
      {
        lines: [
          state({ run: 1, alive: true, drained: false, head: amended }),
          ...fileLines(verdictPath, replaced),
          state({ run: 1, alive: false, drained: true, head: amended, exit: { code: 0, reason: 'agent_exited' } }),
        ],
      },
    );
    const heldRecord = { path: verdictPath, sha256: sha256Of(verdict), head: second };

    // The first panel stops while the verdict is held: the link keeps it with the head it was held at.
    const firstAbort = stopSignal();
    const firstClock = manualClock();
    const onHeldFirst = vi.fn();
    const firstRun = syncRemoteWorker(writeSpec(), { cwd: base, clock: firstClock.clock, signal: firstAbort.signal, onHeld: onHeldFirst, launchAttemptId: ATTEMPT });
    await until(() => onHeldFirst.mock.calls.length === 1);
    expect(linkRecord()).toMatchObject({ held_verdicts: [heldRecord] });
    firstAbort.abort();
    await expect(firstRun).rejects.toMatchObject({ code: 'aborted' });

    // The panel restarts in the same attempt and the host sends the same bytes: their head no longer continues the held one.
    const secondAbort = stopSignal();
    const secondClock = manualClock();
    const onHeldSecond = vi.fn();
    const secondRun = syncRemoteWorker(writeSpec(), { cwd: base, clock: secondClock.clock, signal: secondAbort.signal, onHeld: onHeldSecond, launchAttemptId: ATTEMPT });
    await until(() => onHeldSecond.mock.calls.length === 1 || storedLines(verdictPath).length === 1);
    expect(onHeldSecond).toHaveBeenCalledWith(expect.stringContaining('history was rewritten'));
    expect(storedLines(verdictPath)).toHaveLength(0);
    expect(linkRecord()).toMatchObject({ held_verdicts: [heldRecord] });
    secondAbort.abort();
    await expect(secondRun).rejects.toMatchObject({ code: 'aborted' });

    // A new verdict of the agent replaces the held one: it is stored at the amended head, and no held record is left.
    const lastClock = manualClock();
    const lastRun = syncRemoteWorker(writeSpec(), { cwd: base, clock: lastClock.clock, launchAttemptId: ATTEMPT });
    expect(await lastRun).toBe(0);
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ event: 'stored', path: verdictPath, sha256: sha256Of(replaced) })]);
    expect(linkRecord()).not.toHaveProperty('held_verdicts');
    expect(linkRecord()).toMatchObject({ state: 'ended', last_error: null });
  });

  it('takes the head of a worker that has no commit of its own, when the leader holds no ref for it', async () => {
    const { first } = setupRepo({ leaderHoldsSecond: false });
    // The host's worker branch is still at the base: it has no commit to send, so it reports the head as missing.
    process.env.FAKE_SSH_MISSING_HEAD = first;
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: first, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(git(base, ['rev-parse', `refs/omc/remote/${WORKER_ID}`])).toBe(first);
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ event: 'stored', path: verdictPath, sha256: sha256Of(verdict) })]);
    expect(storedLines(verdictPath)[0]).not.toHaveProperty('rejected');
  });

  it('refuses a held verdict whose history was rewritten once the agent has ended, and ends the sync', async () => {
    const { first, second } = setupRepo();
    // The amended commit has the commit before the held one as its parent, so the held head is not one of its ancestors.
    const amended = git(base, ['commit-tree', `${second}^{tree}`, '-p', first, '-m', 'amended work']);
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValueOnce({ fetched_head: amended })
      .mockResolvedValueOnce({ fetched_head: amended });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, head: second }), ...fileLines(verdictPath, verdict)], exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, head: amended, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    const onHeld = vi.fn();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onHeld });
    await until(() => onHeld.mock.calls.length === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(storedLines(verdictPath)).toEqual([
      expect.objectContaining({ event: 'stored', path: verdictPath, sha256: sha256Of(verdict), rejected: expect.stringContaining('history was rewritten') }),
    ]);
    expect(existsSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, `verdict-1-${ATTEMPT}.json`))).toBe(false);
    expect(linkRecord()).not.toHaveProperty('held_verdicts');
    expect(linkRecord()).toMatchObject({ state: 'ended' });
  });

  it('refuses a verdict whose history was rewritten at once when the run only drains, and ends the sync', async () => {
    const { first, second } = setupRepo();
    // The amended commit has the commit before the held one as its parent, so the held head is not one of its ancestors.
    const amended = git(base, ['commit-tree', `${second}^{tree}`, '-p', first, '-m', 'amended work']);
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    // An earlier run held the verdict at the second head; this run only drains, and the host sends the bytes again.
    writeLink({ held_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), head: second }] });
    vi.mocked(fetchRemoteBranch).mockResolvedValueOnce({ fetched_head: amended }).mockResolvedValueOnce({ fetched_head: amended });
    hostLines([
      state({ run: 1, alive: true, drained: false, head: amended }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: amended, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();
    const onHeld = vi.fn();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock, untilDrained: true, onHeld })).toBe(0);
    expect(onHeld).not.toHaveBeenCalled();
    expect(storedLines(verdictPath)).toEqual([
      expect.objectContaining({ event: 'stored', path: verdictPath, sha256: sha256Of(verdict), rejected: expect.stringContaining('history was rewritten') }),
    ]);
    expect(linkRecord()).not.toHaveProperty('held_verdicts');
  });

  it('ends the sync once the host has drained, although a verdict restored from the link has no bytes to judge', async () => {
    const { second } = setupRepo();
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    // The host sends no bytes of this verdict again: its version was delivered, or its file is gone.
    writeLink({ held_verdicts: [{ path: verdictPath, sha256: 'b'.repeat(64), head: second }] });
    hostLines([state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(storedLines(verdictPath)).toHaveLength(0);
    expect(linkRecord()).not.toHaveProperty('held_verdicts');
  });

  it('keeps a verdict that an earlier attempt held, so a new attempt does not approve a head that does not continue it', async () => {
    const { first, second } = setupRepo();
    // The amended commit has the commit before the held one as its parent, so the held head is not one of its ancestors.
    const amended = git(base, ['commit-tree', `${second}^{tree}`, '-p', first, '-m', 'amended work']);
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValueOnce({ fetched_head: amended });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, head: second }), ...fileLines(verdictPath, verdict)] },
      {
        lines: [
          state({ run: 1, launch_attempt_id: 'attempt-2', alive: true, drained: false, head: amended }),
          ...fileLines(verdictPath, verdict),
        ],
      },
    );

    const firstAbort = stopSignal();
    const onHeldFirst = vi.fn();
    const firstRun = syncRemoteWorker(writeSpec(), { cwd: base, clock: manualClock().clock, signal: firstAbort.signal, onHeld: onHeldFirst });
    await until(() => onHeldFirst.mock.calls.length === 1);
    firstAbort.abort();
    await expect(firstRun).rejects.toMatchObject({ code: 'aborted' });

    // The host still holds the same bytes under the same path: the new attempt judges them against the head they were held at.
    const secondAbort = stopSignal();
    const onHeldSecond = vi.fn();
    const secondRun = syncRemoteWorker(writeSpec(), {
      cwd: base,
      clock: manualClock().clock,
      signal: secondAbort.signal,
      onHeld: onHeldSecond,
      launchAttemptId: 'attempt-2',
    });
    await until(() => onHeldSecond.mock.calls.length === 1);
    expect(onHeldSecond).toHaveBeenCalledWith(expect.stringContaining('history was rewritten'));
    expect(storedLines(verdictPath)).toHaveLength(0);
    expect(linkRecord()).toMatchObject({ held_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), head: second }] });
    secondAbort.abort();
    await expect(secondRun).rejects.toMatchObject({ code: 'aborted' });
  });

  it('holds a verdict while the host reports no head, and stores it once the host reports one', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValueOnce({ fetched_head: second }).mockResolvedValueOnce({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    connections(
      {
        lines: [
          state({ run: 1, alive: true, drained: false, head: '' }),
          ...fileLines(verdictPath, verdict),
          state({ run: 1, alive: true, drained: false, head: second }),
        ],
        exitOnPing: true,
      },
      { lines: [state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    const onHeld = vi.fn();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onHeld });
    await until(() => onHeld.mock.calls.length === 1);
    expect(onHeld).toHaveBeenCalledWith(expect.stringContaining('did not report the head'));
    expect(fetchCalls()).toBe(0);
    expect(storedLines(verdictPath)).toHaveLength(0);

    expect(fire(LEASE_MS)).toBe(true);
    await until(() => storedLines(verdictPath).length === 1);
    expect(vi.mocked(fetchRemoteBranch).mock.calls[0][1]).toBe(second);
    expect(storedLines(verdictPath)[0]).not.toHaveProperty('rejected');

    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);
    expect(await run).toBe(0);
  });

  it('refuses a verdict whose merge failed twice when the run only drains, and ends without a connection retry', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();
    const onRetry = vi.fn();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock, untilDrained: true, onRetry })).toBe(0);
    expect(onRetry).not.toHaveBeenCalled();
    // The merge is tried twice, then the final fetch of the drained head comes.
    expect(fetchCalls()).toBe(3);
    expect(sentLines()).toContainEqual(expect.objectContaining({ event: 'stored', path: verdictPath, rejected: 'the merge failed' }));
    expect(existsSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, `verdict-1-${ATTEMPT}.json`))).toBe(false);
  });

  it('retries a merge that failed once when the run only drains, and stores the verdict once the merge succeeds', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock, untilDrained: true })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ event: 'stored', sha256: sha256Of(verdict) })]);
    expect(storedLines(verdictPath)[0]).not.toHaveProperty('rejected');
    expect(linkRecord()).not.toHaveProperty('rejected_verdicts');
  });

  it('judges the same verdict bytes sent again on the same connection against the head they were refused at', async () => {
    const { first, second } = setupRepo();
    const amended = git(base, ['commit-tree', `${second}^{tree}`, '-p', first, '-m', 'amended work']);
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValue({ fetched_head: amended });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: true, drained: false, head: amended }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: amended, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock, untilDrained: true })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([
      expect.objectContaining({ event: 'stored', sha256: sha256Of(verdict), rejected: 'the merge failed' }),
      expect.objectContaining({ event: 'stored', sha256: sha256Of(verdict), rejected: expect.stringContaining('history was rewritten') }),
    ]);
    // Two tries of the merge for the first version, one fetch for the second, which the amended head does not continue, then the final
    // fetch of the drained head.
    expect(fetchCalls()).toBe(4);
    expect(linkRecord()).toMatchObject({
      rejected_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), head: second, reason: expect.stringContaining('history was rewritten') }],
    });
  });

  it('judges the same verdict bytes again after the bridge starts again in the same attempt, under the head they were refused at', async () => {
    const { first, second } = setupRepo();
    const amended = git(base, ['commit-tree', `${second}^{tree}`, '-p', first, '-m', 'amended work']);
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValue({ fetched_head: amended });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, head: second }), ...fileLines(verdictPath, verdict)] },
      {
        lines: [
          state({ run: 1, alive: true, drained: false, head: amended }),
          ...fileLines(verdictPath, verdict),
          state({ run: 1, alive: false, drained: true, head: amended, exit: { code: 0, reason: 'agent_exited' } }),
        ],
      },
    );

    const firstAbort = stopSignal();
    const firstRun = syncRemoteWorker(writeSpec(), { cwd: base, clock: manualClock().clock, untilDrained: true, signal: firstAbort.signal });
    await until(() => storedLines(verdictPath).length === 1);
    firstAbort.abort();
    await expect(firstRun).rejects.toMatchObject({ code: 'aborted' });
    expect(linkRecord()).toMatchObject({ rejected_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), reason: 'the merge failed' }] });

    // The host sends the same bytes under the amended head: the refusal stands, and the final fetch is the only one.
    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock: manualClock().clock, untilDrained: true })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([
      expect.objectContaining({ sha256: sha256Of(verdict), rejected: 'the merge failed' }),
      expect.objectContaining({ sha256: sha256Of(verdict), rejected: expect.stringContaining('history was rewritten') }),
    ]);
    // The second run judges the bytes under the head they were refused at, so the amended head is fetched for them: four fetches in all.
    expect(fetchCalls()).toBe(4);
    expect(linkRecord()).toMatchObject({ last_error: expect.stringContaining('history was rewritten') });
  });

  it('keeps the branch hold of a verdict refused for its branch, until a fetch of the branch succeeds', async () => {
    const message = 'the worker works on another branch on the host';
    const head = 'c'.repeat(40);
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_branch_switched', message } })
      .mockResolvedValue({ fetched_head: head });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([state({ run: 1, alive: true, drained: false, head }), ...fileLines(verdictPath, verdict)]);
    const controller = stopSignal();
    const { clock, fire } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await until(() => storedLines(verdictPath).length === 1);
    // The refusal names the branch, which still does not take the worker's commits: the hold stays for team wait and the lease renewal.
    expect(linkRecord()).toMatchObject({ state: 'connected', last_error: message, held: message });

    // The lease renewal fetches the branch again, and the fetch succeeds: the hold and its error are over.
    expect(fire(LEASE_MS)).toBe(true);
    await until(() => fetchCalls() === 2 && linkRecord()?.held === undefined);
    expect(linkRecord()).toMatchObject({ state: 'connected', last_error: null });
    expect(linkRecord()).not.toHaveProperty('held');

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('stores a verdict whose branch was switched once the same bytes arrive under a head that continues the refused one', async () => {
    const { first, second } = setupRepo();
    const message = 'the worker works on another branch on the host';
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_branch_switched', message } })
      .mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      state({ run: 1, alive: true, drained: false, head: first }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: true, drained: false, head: second }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([
      expect.objectContaining({ sha256: sha256Of(verdict), rejected: message }),
      expect.objectContaining({ sha256: sha256Of(verdict) }),
    ]);
    expect(storedLines(verdictPath)[1]).not.toHaveProperty('rejected');
    expect(existsSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, `verdict-1-${ATTEMPT}.json`))).toBe(true);
    expect(linkRecord()).not.toHaveProperty('rejected_verdicts');
    expect(linkRecord()).not.toHaveProperty('held');
  });

  it('stores a verdict whose branch was switched once the same bytes arrive under a continuing head, after the bridge starts again', async () => {
    const { first, second } = setupRepo();
    const message = 'the worker works on another branch on the host';
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_branch_switched', message } })
      .mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, head: first }), ...fileLines(verdictPath, verdict)] },
      {
        lines: [
          state({ run: 1, alive: true, drained: false, head: second }),
          ...fileLines(verdictPath, verdict),
          state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
        ],
      },
    );

    const firstAbort = stopSignal();
    const firstRun = syncRemoteWorker(writeSpec(), { cwd: base, clock: manualClock().clock, signal: firstAbort.signal });
    await until(() => storedLines(verdictPath).length === 1);
    firstAbort.abort();
    await expect(firstRun).rejects.toMatchObject({ code: 'aborted' });
    expect(linkRecord()).toMatchObject({ rejected_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), reason: message, head: first }] });

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock: manualClock().clock })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([
      expect.objectContaining({ sha256: sha256Of(verdict), rejected: message }),
      expect.objectContaining({ sha256: sha256Of(verdict) }),
    ]);
    expect(storedLines(verdictPath)[1]).not.toHaveProperty('rejected');
    expect(linkRecord()).not.toHaveProperty('rejected_verdicts');
    expect(linkRecord()).not.toHaveProperty('held');
  });

  it('judges other bytes on the path of a refused verdict as they come, and drops the refusal of the bytes they replace', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const refused = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'reject', summary: 'first', findings: [] }));
    const replaced = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'second', findings: [] }));
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second }),
      ...fileLines(verdictPath, refused),
      ...fileLines(verdictPath, replaced),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock, untilDrained: true })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([
      expect.objectContaining({ sha256: sha256Of(refused), rejected: 'the merge failed' }),
      expect.objectContaining({ sha256: sha256Of(replaced) }),
    ]);
    expect(storedLines(verdictPath)[1]).not.toHaveProperty('rejected');
    expect(linkRecord()).not.toHaveProperty('rejected_verdicts');
    expect(linkRecord()).toMatchObject({ last_error: null });
  });

  it('drops the refusal of a content that other bytes on its path replace, from the last error too', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const invalid = Buffer.from('{"role":"executor"}');
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second }),
      ...fileLines(verdictPath, invalid),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([
      expect.objectContaining({ sha256: sha256Of(invalid), rejected: expect.stringContaining('must be sent again with changed content') }),
      expect.objectContaining({ sha256: sha256Of(verdict) }),
    ]);
    expect(storedLines(verdictPath)[1]).not.toHaveProperty('rejected');
    expect(linkRecord()).toMatchObject({ last_error: null });
    expect(linkRecord()).not.toHaveProperty('rejected_verdicts');
  });

  it('answers the same refused verdict bytes from memory, and tells the worker once why its verdict was not stored', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const invalid = Buffer.from('{"role":"executor"}');
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second }),
      ...fileLines(verdictPath, invalid),
      ...fileLines(verdictPath, invalid),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([
      expect.objectContaining({ sha256: sha256Of(invalid), rejected: expect.stringContaining('must be sent again with changed content') }),
      expect.objectContaining({ sha256: sha256Of(invalid), rejected: expect.stringContaining('must be sent again with changed content') }),
    ]);
    // The second send is answered from the refusal: no fetch and no second message. The fetches are the first judgement and the final one.
    expect(fetchCalls()).toBe(2);
    expect((await messageBodies()).filter((body) => body.includes('must be sent again with changed content'))).toHaveLength(1);
    expect(linkRecord()).toMatchObject({ rejected_verdicts: [{ path: verdictPath, sha256: sha256Of(invalid), reason: expect.any(String) }] });
    expect(linkRecord()?.rejected_verdicts).toEqual([{ path: verdictPath, sha256: sha256Of(invalid), reason: expect.any(String) }]);
  });

  it('judges the bytes of a verdict that a refusal of an earlier attempt named, since that refusal does not apply to this attempt', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    writeLink({ launch_attempt_id: 'older-attempt', rejected_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), reason: 'the merge failed' }] });
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ sha256: sha256Of(verdict) })]);
    expect(storedLines(verdictPath)[0]).not.toHaveProperty('rejected');
  });

  it('does not store the bytes a connection sent before the agent ended, when the host sends the newer version after the end', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const older = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'reject', summary: 'older', findings: [] }));
    const newer = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'newer', findings: [] }));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, head: second }), ...fileLines(verdictPath, older)], exitOnPing: true },
      {
        lines: [
          state({ run: 1, alive: false, drained: false, head: second }),
          ...fileLines(verdictPath, newer),
          state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
        ],
      },
    );
    const { clock, fire, active } = manualClock();
    const onHeld = vi.fn();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onHeld });
    await until(() => onHeld.mock.calls.length === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ sha256: sha256Of(newer) })]);
    expect(storedLines(verdictPath)[0]).not.toHaveProperty('rejected');
  });

  it('keeps at most 16 refusals in the link, and forgets the oldest first', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } });
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    const paths = Array.from({ length: 17 }, (_, index) => `workers/${WORKER}/verdict-${index + 1}-${ATTEMPT}.json`);
    hostLines([
      ...paths.flatMap((path) => fileLines(path, verdict)),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock, untilDrained: true })).toBe(0);
    expect(paths.flatMap((path) => storedLines(path))).toHaveLength(17);
    const kept = (linkRecord()?.rejected_verdicts ?? []) as Array<{ path: string }>;
    expect(kept.map((entry) => entry.path)).toEqual(paths.slice(1));
  });

  it('judges a held verdict as soon as the agent has ended, without waiting for the lease renewal', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, head: second }), ...fileLines(verdictPath, verdict)], exitOnPing: true },
      // The host sends the held verdict again after the agent has ended, and it is judged on arrival.
      { lines: [state({ run: 1, alive: false, drained: false, head: second }), ...fileLines(verdictPath, verdict)] },
    );
    const { clock, fire, active } = manualClock();
    const onHeld = vi.fn();
    const controller = stopSignal();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onHeld, signal: controller.signal });
    await until(() => onHeld.mock.calls.length === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    // The agent has ended and the host has not drained: the lease renewal never fired, and the held verdict is stored already.
    await until(() => storedLines(verdictPath).length === 1);
    expect(storedLines(verdictPath)[0]).not.toHaveProperty('rejected');
    expect(linkRecord()).not.toHaveProperty('held_verdicts');

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('clears the branch hold that a verdict without a reported head left, once the verdict is refused', async () => {
    setupRepo();
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      state({ run: 1, alive: true, drained: false, head: '' }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: '', exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();
    const onHeld = vi.fn();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock, onHeld })).toBe(0);
    expect(onHeld).toHaveBeenCalledWith(expect.stringContaining('did not report the head'));
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ rejected: expect.stringContaining('did not report the head') })]);
    expect(linkRecord()).not.toHaveProperty('held');
  });

  it('records the reason of a refused verdict as the last error of the link', async () => {
    const { first, second } = setupRepo();
    // The amended commit has the commit before the held one as its parent, so the held head is not one of its ancestors.
    const amended = git(base, ['commit-tree', `${second}^{tree}`, '-p', first, '-m', 'amended work']);
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: amended });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    // An earlier run held the verdict at the second head; this run only drains, and the host sends the bytes again.
    writeLink({ held_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), head: second }] });
    hostLines([
      state({ run: 1, alive: true, drained: false, head: amended }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: amended, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock, untilDrained: true })).toBe(0);
    expect(linkRecord()).toMatchObject({ last_error: expect.stringContaining('history was rewritten') });
  });

  it('records the verdicts dropped at the drain as the last error of the link', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    // The host sends no bytes of this verdict again, so the drained run drops it.
    writeLink({ held_verdicts: [{ path: verdictPath, sha256: 'b'.repeat(64), head: second }] });
    hostLines([state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(linkRecord()).toMatchObject({ last_error: `${verdictPath} was dropped: the host drained without sending its bytes` });
  });

  it('records the exit reason of a run that ended without a verdict, and drops no verdict', async () => {
    hostLines([state({ run: 1, alive: false, drained: true, exit: { code: null, reason: 'terminated' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(1);
    const record = linkRecord();
    expect(record).toMatchObject({ state: 'ended', run_exit: 'terminated', last_error: 'terminated' });
    expect(record).not.toHaveProperty('dropped_verdicts');
  });

  it('keeps a verdict dropped at the drain in the link after the run ends, and the exit reason in run_exit', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const sha = 'b'.repeat(64);
    const reason = `${verdictPath} was dropped: the host drained without sending its bytes`;
    writeLink({ held_verdicts: [{ path: verdictPath, sha256: sha, head: second }] });
    hostLines([state({ run: 1, alive: false, drained: true, head: second, exit: { code: 1, reason: 'terminated' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(1);
    expect(linkRecord()).toMatchObject({
      state: 'ended',
      run_exit: 'terminated',
      last_error: reason,
      dropped_verdicts: [{ path: verdictPath, sha256: sha, reason }],
    });
  });

  it('forgets a dropped verdict once the verdict of its path is stored in the same attempt', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    writeLink({ held_verdicts: [{ path: verdictPath, sha256: 'b'.repeat(64), head: second }] });
    connections(
      { lines: [state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } })] },
      {
        lines: [
          state({ run: 1, alive: true, drained: false, head: second }),
          ...fileLines(verdictPath, verdict),
          state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
        ],
      },
    );
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(linkRecord()).toMatchObject({ dropped_verdicts: [expect.objectContaining({ path: verdictPath })] });

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ sha256: sha256Of(verdict) })]);
    expect(linkRecord()).not.toHaveProperty('dropped_verdicts');
  });

  it('records a verdict that the host refused as dropped, with the host error as its reason and no sha256 known', async () => {
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const reason = 'the worker changes were not committed before the verdict: git failed';
    hostLines([
      state({ run: 1, alive: true, drained: false, error: `${verdictPath}: ${reason}` }),
      state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(linkRecord()).toMatchObject({
      run_exit: 'agent_exited',
      last_error: `${verdictPath}: ${reason}`,
      dropped_verdicts: [{ path: verdictPath, sha256: '', reason }],
    });
  });

  it('keeps at most 16 dropped verdicts in the link, and forgets the oldest first', async () => {
    const paths = Array.from({ length: 17 }, (_, index) => `workers/${WORKER}/verdict-${index + 1}-${ATTEMPT}.json`);
    writeLink({ held_verdicts: paths.map((path) => ({ path, sha256: 'b'.repeat(64), head: '' })) });
    hostLines([state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    const kept = (linkRecord()?.dropped_verdicts ?? []) as Array<{ path: string }>;
    expect(kept.map((entry) => entry.path)).toEqual(paths.slice(1));
  });

  it('keeps the dropped verdicts and the exit reason of this attempt when the panel starts again', async () => {
    const dropped = [{ path: `workers/${WORKER}/verdict-1-${ATTEMPT}.json`, sha256: 'b'.repeat(64), reason: 'the merge failed' }];
    writeLink({ dropped_verdicts: dropped, run_exit: 'terminated' });
    hostLines([]);
    const { clock } = manualClock();
    const controller = stopSignal();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await until(() => linkRecord()?.state === 'reconnecting');
    expect(linkRecord()).toMatchObject({ state: 'reconnecting', dropped_verdicts: dropped, run_exit: 'terminated' });

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('starts a new attempt without the dropped verdicts and the exit reason of an earlier attempt', async () => {
    const dropped = [{ path: `workers/${WORKER}/verdict-1-${ATTEMPT}.json`, sha256: 'b'.repeat(64), reason: 'the merge failed' }];
    writeLink({ launch_attempt_id: 'older-attempt', dropped_verdicts: dropped, run_exit: 'terminated' });
    hostLines([]);
    const { clock } = manualClock();
    const controller = stopSignal();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await until(() => linkRecord()?.launch_attempt_id === ATTEMPT);
    expect(linkRecord()).toMatchObject({ state: 'reconnecting' });
    expect(linkRecord()).not.toHaveProperty('dropped_verdicts');
    expect(linkRecord()).not.toHaveProperty('run_exit');

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('does not store a held verdict whose path the host has refused, and keeps the refusal', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    const reason = 'the worker changes were not committed before the verdict: git failed';
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: true, drained: false, head: second, error: `${verdictPath}: ${reason}` }),
      state({ run: 1, alive: false, drained: false, head: second }),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([]);
    expect(existsSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, `verdict-1-${ATTEMPT}.json`))).toBe(false);
    expect(linkRecord()).toMatchObject({ run_exit: 'agent_exited', dropped_verdicts: [{ path: verdictPath, sha256: '', reason }] });
  });

  it('forgets the host refusal of a verdict path once its bytes arrive again', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second, error: `${verdictPath}: the worker changes were not committed: git failed` }),
      ...fileLines(verdictPath, verdict),
    ]);
    const controller = stopSignal();
    const { clock } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    // The held record is written after the dropped record is cleared, so its presence shows the clearing is on disk.
    await until(() => linkRecord()?.held_verdicts !== undefined);
    expect(linkRecord()?.dropped_verdicts ?? []).toEqual([]);

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('keeps the head of a refused verdict as a held one when the connection ends during its fetch', async () => {
    const { first, second } = setupRepo();
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    writeLink({ rejected_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), reason: 'the merge failed', head: first }] });
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    vi.mocked(fetchRemoteBranch).mockImplementationOnce(async () => {
      await gate;
      return { fetched_head: second };
    });
    connections({
      lines: [state({ run: 1, alive: true, drained: false, head: second }), ...fileLines(verdictPath, verdict)],
      exitOnPing: true,
    });
    const controller = stopSignal();
    const { clock, fire } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await until(() => fetchCalls() === 1);
    // The ping ends the connection while the fetch of the verdict waits.
    expect(fire(PING_MS)).toBe(true);
    await until(() => linkRecord()?.state === 'reconnecting' && linkRecord()?.held_verdicts !== undefined);
    release();
    controller.abort();

    await expect(run).rejects.toMatchObject({ code: 'aborted' });
    expect(linkRecord()).toMatchObject({ held_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), head: first }] });
  });

  it('shows the reason of a dropped verdict as the last error when the panel starts again', async () => {
    writeLink({ dropped_verdicts: [{ path: `workers/${WORKER}/verdict-1-${ATTEMPT}.json`, sha256: 'b'.repeat(64), reason: 'the merge failed' }] });
    hostLines([state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(linkLastError()).toBe('the merge failed');
  });

  it('keeps the dropped verdicts of the attempt the spec follows, when the panel starts in another attempt', async () => {
    const dropped = [{ path: `workers/${WORKER}/verdict-1-${ATTEMPT}.json`, sha256: 'b'.repeat(64), reason: 'the merge failed' }];
    writeLink({ launch_attempt_id: 'older-attempt', dropped_verdicts: dropped });
    hostLines([]);
    const { clock } = manualClock();
    const controller = stopSignal();

    const run = syncRemoteWorker(writeSpec({ expect_attempt_id: 'older-attempt' }), { cwd: base, clock, signal: controller.signal });
    await until(() => linkRecord()?.launch_attempt_id === ATTEMPT);
    expect(linkRecord()).toMatchObject({ state: 'reconnecting', dropped_verdicts: dropped });

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('does not write the link record when a newer connection supersedes the sync', async () => {
    hostLines([{ event: 'superseded' }]);
    const { clock } = manualClock();

    await expect(syncRemoteWorker(writeSpec(), { cwd: base, clock })).rejects.toMatchObject({ code: 'superseded' });
    expect(linkRecord()).toMatchObject({ state: 'reconnecting' });
    expect(remoteLog()).toContain('sync ends: a newer connection to the worker took over');
  });

  it('sends no gone line for a file the leader still sends, where the disk reports its name missing', async () => {
    const file = `workers/${WORKER}/files/in/a.txt`;
    leaderFile(file, 'a');
    const actual = await vi.importActual<typeof import('../remote-leader-files.js')>('../remote-leader-files.js');
    let missingChecks = 0;
    vi.mocked(leaderFileMissing).mockImplementation((root, path) => {
      if (path !== file) return actual.leaderFileMissing(root, path);
      missingChecks += 1;
      return true;
    });
    connections({ lines: [state({ run: 1, alive: true, drained: false })], echoStored: true });
    const controller = stopSignal();
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await scanUntil(fire, active, () => sentFiles(file).length >= 1);
    await scanUntil(fire, active, () => missingChecks >= 1);
    leaderFile(file, 'aa');
    // The scan that sends the new version runs after every scan before it, so the gone lines of those scans are on the wire by then.
    await scanUntil(fire, active, () => sentFiles(file).some((line) => line.sha256 === sha256Of(Buffer.from('aa'))));
    expect(goneLines()).toEqual([]);

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('names a gone line that the host did not remove as not removed, when the host gives a reason', async () => {
    const file = `workers/${WORKER}/files/in/a.txt`;
    leaderFile(file, 'a');
    connections({ lines: [state({ run: 1, alive: true, drained: false })], echoStored: true, goneRejected: 'the file is in use on the host' });
    const controller = stopSignal();
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await scanUntil(fire, active, () => sentFiles(file).length >= 1);
    rmSync(join(teamStateRoot(base, TEAM), file));
    await scanUntil(fire, active, () => remoteLog().includes('was not removed by the host'));
    expect(remoteLog()).toContain(`${file} was not removed by the host: the file is in use on the host`);
    expect(remoteLog()).not.toContain('was not stored by the host');

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('keeps the record of a sync that the progress watchdog ended, when its drained run completes afterwards', async () => {
    const { second } = setupRepo();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    vi.mocked(fetchRemoteBranch).mockImplementationOnce(async () => {
      await gate;
      return { fetched_head: second };
    });
    hostLines([state({ run: 1, alive: false, drained: true, head: second, exit: { code: null, reason: 'terminated' } })]);
    const { clock, fire } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, timeoutMs: PROGRESS_MS });
    await until(() => fetchCalls() === 1);
    expect(fire(PROGRESS_MS)).toBe(true);
    await expect(run).rejects.toMatchObject({ code: 'no_progress' });
    const writes = vi.mocked(writeRemoteLink).mock.calls.length;

    release();
    // The steps after the fetch wait for nothing on the disk, so one turn of the event loop runs them all: a write they would make is counted.
    await new Promise((resolve) => setImmediate(resolve));
    expect(vi.mocked(writeRemoteLink).mock.calls.length).toBe(writes);
    expect(linkRecord()).toMatchObject({ state: 'ended', last_error: 'the sync made no progress for 7000 ms' });
    expect(linkRecord()).not.toHaveProperty('run_exit');
  });

  it('writes nothing to the link record when a step in flight saves it after the sync has been stopped', async () => {
    const { second } = setupRepo();
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    let returned = (): void => undefined;
    const fetchReturned = new Promise<void>((resolve) => {
      returned = () => resolve();
    });
    vi.mocked(fetchRemoteBranch).mockImplementationOnce(async (spec, head) => {
      await gate;
      await spec.saveFetchedHead(head);
      returned();
      return { fetched_head: head };
    });
    hostLines([state({ run: 1, alive: true, drained: false, head: second }), ...fileLines(verdictPath, verdict)]);
    const controller = stopSignal();
    const { clock } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await until(() => fetchCalls() === 1);
    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
    const stopped = linkRecord();

    release();
    await fetchReturned;
    expect(linkRecord()).toEqual(stopped);
  });

  it('does not end the sync on a branch switch that an earlier connection found, until a fetch of this connection finds it again', async () => {
    const { second } = setupRepo();
    const message = 'the worker works on another branch on the host';
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_branch_switched', message } })
      .mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    const heartbeat = Buffer.from(JSON.stringify({ last_turn_at: new Date(START).toISOString() }));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, head: second }), ...fileLines(verdictPath, verdict)], exitOnPing: true },
      {
        lines: [
          state({ run: 1, alive: false, drained: false, head: second }),
          ...fileLines(`workers/${WORKER}/heartbeat.json`, heartbeat),
          state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
        ],
      },
    );
    const { clock, fire, active } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    await until(() => storedLines(verdictPath).length === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(existsSync(join(teamStateRoot(base, TEAM), 'workers', WORKER, 'heartbeat.json'))).toBe(true);
  });

  it('judges a held verdict as soon as its agent has died, on the connection that sent its bytes', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second }),
      ...fileLines(verdictPath, verdict),
      // The agent has died, but the run has not drained: the held verdict is judged now, not at the lease renewal or the drain.
      state({ run: 1, alive: false, drained: false, head: second }),
    ]);
    const controller = stopSignal();
    const { clock } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await until(() => storedLines(verdictPath).length === 1);
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ sha256: sha256Of(verdict), rejected: 'the merge failed' })]);
    expect(linkRecord()).toMatchObject({ rejected_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), reason: 'the merge failed', head: second }] });
    expect(await readRemoteLink(TEAM, WORKER, base)).not.toHaveProperty('held_verdicts');

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('keeps no dropped verdict for a repeated host error after the verdict was stored, or for an error that names no verdict', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    const refusal = `${verdictPath}: the worker changes were not committed before the verdict: git failed`;
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second, error: refusal }),
      ...fileLines(verdictPath, verdict),
      // The host keeps its last error for the connection: the same error comes again once the verdict is stored.
      state({ run: 1, alive: true, drained: false, head: second, error: refusal }),
      state({ run: 1, alive: true, drained: false, head: second, error: 'the agent session: did not answer the nudge' }),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ sha256: sha256Of(verdict) })]);
    expect(storedLines(verdictPath)[0]).not.toHaveProperty('rejected');
    expect(await readRemoteLink(TEAM, WORKER, base)).not.toHaveProperty('dropped_verdicts');
  });

  it('records an empty exit reason when the run drains without one', async () => {
    hostLines([state({ run: 1, alive: false, drained: true })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(linkRecord()).toMatchObject({ state: 'ended', run_exit: '' });
  });

  it('keeps no exit reason on the link when a host error ends the sync', async () => {
    hostLines([{ event: 'error', code: 'bad_request', message: 'the sync request is malformed' }]);
    const { clock } = manualClock();

    await expect(syncRemoteWorker(writeSpec(), { cwd: base, clock })).rejects.toMatchObject({ code: 'bad_request' });
    expect(linkRecord()).toMatchObject({ state: 'ended', last_error: 'the sync request is malformed' });
    expect(linkRecord()).not.toHaveProperty('run_exit');
  });

  it('records a refusal named by the last state line of a drained run as a dropped verdict', async () => {
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const reason = 'the worker changes were not committed before the verdict: git failed';
    hostLines([state({ run: 1, alive: false, drained: true, error: `${verdictPath}: ${reason}`, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(linkRecord()).toMatchObject({
      run_exit: 'agent_exited',
      last_error: `${verdictPath}: ${reason}`,
      dropped_verdicts: [{ path: verdictPath, sha256: '', reason }],
    });
  });

  it('refuses a held verdict that the host sends again after the agent has died and before the run drains', async () => {
    const { first, second } = setupRepo();
    // The amended commit has the commit before the held one as its parent, so the held head is not one of its ancestors.
    const amended = git(base, ['commit-tree', `${second}^{tree}`, '-p', first, '-m', 'amended work']);
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValueOnce({ fetched_head: amended })
      .mockResolvedValueOnce({ fetched_head: amended });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, head: second }), ...fileLines(verdictPath, verdict)], exitOnPing: true },
      {
        lines: [
          state({ run: 1, alive: false, drained: false, head: amended }),
          ...fileLines(verdictPath, verdict),
          state({ run: 1, alive: false, drained: true, head: amended, exit: { code: 0, reason: 'agent_exited' } }),
        ],
      },
    );
    const { clock, fire, active } = manualClock();
    const onHeld = vi.fn();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onHeld });
    await until(() => onHeld.mock.calls.length === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(storedLines(verdictPath)).toEqual([
      expect.objectContaining({ event: 'stored', path: verdictPath, sha256: sha256Of(verdict), rejected: expect.stringContaining('history was rewritten') }),
    ]);
    expect(onHeld).toHaveBeenCalledTimes(1);
    expect(await readRemoteLink(TEAM, WORKER, base)).not.toHaveProperty('held_verdicts');
  });

  it('retries the held branch on the lease renewal when the only verdict that waits has a path the host refused', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: true, drained: false, head: second, error: `${verdictPath}: the worker changes were not committed: git failed` }),
    ]);
    const controller = stopSignal();
    const { clock, fire } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await until(() => linkRecord()?.held_verdicts !== undefined && linkRecord()?.dropped_verdicts !== undefined);
    expect(fetchCalls()).toBe(1);
    expect(fire(LEASE_MS)).toBe(true);
    await until(() => fetchCalls() === 2);

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('clears the last error that a host refusal of a verdict left, once the verdict arrives and is stored', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    const refusal = `${verdictPath}: the worker changes were not committed before the verdict: git failed`;
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second, error: refusal }),
      ...fileLines(verdictPath, verdict),
      // The host keeps its last error for the connection: the same error comes again once the verdict is stored.
      state({ run: 1, alive: false, drained: true, head: second, error: refusal, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    const record = await readRemoteLink(TEAM, WORKER, base);
    expect(record).toMatchObject({ run_exit: 'agent_exited', last_error: null });
    expect(record).not.toHaveProperty('dropped_verdicts');
  });

  it('records the reason of a held verdict that the drained run drops as the last error and as a dropped verdict', async () => {
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const reason = `${verdictPath} was dropped: the host drained without sending its bytes`;
    writeLink({ held_verdicts: [{ path: verdictPath, sha256: 'a'.repeat(64), head: 'b'.repeat(40) }] });
    hostLines([state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      last_error: reason,
      dropped_verdicts: [{ path: verdictPath, sha256: 'a'.repeat(64), reason }],
    });
  });

  it('answers the same bytes that the drained run dropped with the same refusal, not with a judgment against the new head', async () => {
    const { second } = setupRepo();
    vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: second });
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    const reason = `${verdictPath} was dropped: the host drained without sending its bytes`;
    writeLink({ dropped_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), reason }] });
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ sha256: sha256Of(verdict), rejected: reason })]);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      dropped_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), reason }],
    });
  });

  it('refuses a held verdict at the drained end when the host reports no head, and keeps no hold of it', async () => {
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    const refusal = 'The host did not report the head of the worker, so the verdict is not stored.';
    hostLines([
      state({ run: 1, alive: true, drained: false }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ sha256: sha256Of(verdict), rejected: refusal })]);
    const record = await readRemoteLink(TEAM, WORKER, base);
    expect(record).not.toHaveProperty('held');
    expect(record).toMatchObject({ rejected_verdicts: [{ path: verdictPath, sha256: sha256Of(verdict), reason: refusal }] });
  });

  it('tries a branch move that failed once again when the drained end judges the held verdict, and stores it when the retry works', async () => {
    const { second } = setupRepo();
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    // The first fetch holds the verdict while the agent runs; the drained end judges it: its first try fails, its retry works, and the final fetch follows.
    vi.mocked(fetchRemoteBranch)
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_merge_failed', message: 'the merge failed' } })
      .mockResolvedValue({ fetched_head: second });
    hostLines([
      state({ run: 1, alive: true, drained: false, head: second }),
      ...fileLines(verdictPath, verdict),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(fetchCalls()).toBe(4);
    expect(storedLines(verdictPath)).toEqual([expect.objectContaining({ sha256: sha256Of(verdict) })]);
    expect(storedLines(verdictPath)[0]).not.toHaveProperty('rejected');
  });

  it('keeps the refusals and the dropped verdicts of a reattach when the link it finds is of another panel attempt', async () => {
    const rejected = [{ path: `workers/${WORKER}/verdict-1-${ATTEMPT}.json`, sha256: 'a'.repeat(64), reason: 'the merge failed' }];
    const dropped = [{ path: `workers/${WORKER}/verdict-2-${ATTEMPT}.json`, sha256: 'b'.repeat(64), reason: 'the host drained without sending its bytes' }];
    writeLink({ launch_attempt_id: 'panel-1', rejected_verdicts: rejected, dropped_verdicts: dropped });
    hostLines([]);
    const { clock } = manualClock();
    const controller = stopSignal();

    const run = syncRemoteWorker(writeSpec({ expect_attempt_id: 'older-attempt' }), { cwd: base, clock, signal: controller.signal });
    await until(() => linkRecord()?.launch_attempt_id === ATTEMPT);
    expect(linkRecord()).toMatchObject({ state: 'reconnecting', rejected_verdicts: rejected, dropped_verdicts: dropped });

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('keeps the removal request of this attempt on the link until the sync ends', async () => {
    writeLink({ removal_requested: true });
    hostLines([state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ state: 'ended', removal_requested: true });
  });

  it('reads a link record that has no rejected_verdicts key', async () => {
    writeLink({});
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ host: 'build', state: 'ended', last_error: 'old failure' });
  });

  it('reads a link record whose refused verdicts have no head, as an earlier bridge wrote them', async () => {
    const path = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    writeLink({ rejected_verdicts: [{ path, sha256: 'a'.repeat(64), reason: 'the merge failed' }] });
    const record = await readRemoteLink(TEAM, WORKER, base);
    expect(record).toMatchObject({ rejected_verdicts: [{ path, sha256: 'a'.repeat(64), reason: 'the merge failed' }] });
    expect(record?.rejected_verdicts?.[0]).not.toHaveProperty('head');
  });

  it('logs each refusal once: an out file, a verdict whose history was rewritten, and a host file the store refused', async () => {
    const { second } = setupRepo();
    const bytes = Buffer.from('report bytes\n');
    writeFileSync(join(base, 'served.txt'), bytes);
    process.env.FAKE_SSH_FILE = join(base, 'served.txt');
    const badPath = `workers/${WORKER}/files/out/report-03:00.md`;
    const verdictPath = `workers/${WORKER}/verdict-1-${ATTEMPT}.json`;
    const heartbeat = `workers/${WORKER}/heartbeat.json`;
    const verdict = Buffer.from(JSON.stringify({ role: 'executor', task_id: '1', verdict: 'approve', summary: 'done', findings: [] }));
    vi.mocked(fetchRemoteBranch).mockResolvedValueOnce({ fetched_head: null, error: { code: 'remote_history_rewritten', message: 'the history was rewritten' } });
    hostLines([
      { event: 'out', path: badPath, size: bytes.length, sha256: sha256Of(bytes) },
      ...fileLines(verdictPath, verdict),
      ...fileLines(heartbeat, Buffer.from('{}')),
      state({ run: 1, alive: false, drained: true, head: second, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    const refusals = (path: string): string[] => remoteLog().split('\n').filter((line) => line.includes(path) && line.includes('was not stored'));
    expect(refusals(badPath)).toHaveLength(1);
    expect(refusals(verdictPath)).toHaveLength(1);
    expect(refusals(heartbeat)).toHaveLength(1);
  });

  it('names the top level of the git repository in the files it sends, when the leader works in a subdirectory', async () => {
    git(base, ['init', '-q']);
    mkdirSync(join(base, 'pkg'));
    setLeaderCwd(join(base, 'pkg'));
    writeInbox(`Edit ${join(base, 'src', 'a.ts')} now.`);
    connections(
      { lines: [state({ run: 1, alive: true, drained: false })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onFirstSync: () => { firstSyncs += 1; } });
    await until(() => firstSyncs === 1);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    expect(sentFileText(`workers/${WORKER}/inbox.md`)).toContain('Edit /home/build/repo/src/a.ts now.');
  });

  it('drops the last error of an earlier attempt when this attempt starts, before any host answer', async () => {
    writeLink({ launch_attempt_id: 'older-attempt', last_error: 'old failure' });
    hostLines([]);
    const { clock } = manualClock();
    const controller = stopSignal();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await until(() => linkRecord()?.launch_attempt_id === ATTEMPT);
    expect(linkRecord()).toMatchObject({ state: 'reconnecting', last_error: null });

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('keeps the last error of this attempt until the host answers, when this attempt starts', async () => {
    writeLink({ last_error: 'old failure' });
    hostLines([]);
    const { clock } = manualClock();
    const controller = stopSignal();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, signal: controller.signal });
    await until(() => linkRecord()?.state === 'reconnecting');
    expect(linkRecord()).toMatchObject({ state: 'reconnecting', launch_attempt_id: ATTEMPT, last_error: 'old failure' });

    controller.abort();
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
  });

  it('clears the last error of this attempt once the host answers on a connection', async () => {
    writeLink({});
    hostLines([state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(linkRecord()?.last_error).toBeNull();
  });

  it('does not keep a host error of an earlier connection as the reason of a held branch, when the panel starts again', async () => {
    writeLink({ state: 'connected', last_error: 'the nudge did not reach the agent session' });
    hostLines([state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock } = manualClock();

    expect(await syncRemoteWorker(writeSpec(), { cwd: base, clock })).toBe(0);
    expect(linkRecord()).toMatchObject({ state: 'ended', last_error: null });
    expect(linkRecord()).not.toHaveProperty('held');
  });

  it('sends the inbox nudge and the mailbox nudge as two lines, each at most 200 characters', async () => {
    writeInbox('first version');
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onFirstSync: () => { firstSyncs += 1; } });
    await until(() => firstSyncs === 1);
    writeInbox('second version');
    writeWaitingMessages([MESSAGE_ID]);
    await scanUntil(fire, active, () => nudgeCount() === 2);
    const texts = sentLines().flatMap((line) => (line !== 'input_ended' && line.event === 'nudge' ? [String(line.text)] : []));
    expect(texts[0]).toContain('inbox.md');
    expect(texts[1]).toContain(`mailbox/${WORKER}.json`);
    for (const text of texts) expect(text.length).toBeLessThanOrEqual(200);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
  });

  it('names the version of the bytes it sends when a file changed under the same size and mtime after it was hashed', async () => {
    const file = `workers/${WORKER}/files/in/a.txt`;
    const absolute = join(teamStateRoot(base, TEAM), file);
    const mtime = new Date(START);
    leaderFile(file, 'aaaa');
    utimesSync(absolute, mtime, mtime);
    connections(
      { lines: [state({ run: 1, alive: true, drained: false, started: true })], echoStored: true, exitOnPing: true },
      { lines: [state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })] },
    );
    const { clock, fire, active } = manualClock();
    let firstSyncs = 0;

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock, onFirstSync: () => { firstSyncs += 1; } });
    await until(() => firstSyncs === 1);
    leaderFile(file, 'bbbb');
    utimesSync(absolute, mtime, mtime);
    expect(fire(PING_MS)).toBe(true);
    await passRetryPause(fire, active);

    expect(await run).toBe(0);
    const sent = sentLines().filter((line): line is Record<string, unknown> => line !== 'input_ended' && line.event === 'file' && line.path === file);
    const last = sent.at(-1);
    expect(last?.sha256).toBe(sha256Of(Buffer.from('bbbb')));
    expect(Buffer.from(String(last?.data), 'base64').toString('utf8')).toBe('bbbb');
  });
});
