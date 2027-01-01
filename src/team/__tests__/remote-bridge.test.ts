/**
 * Tests of the leader's bridge. A fake ssh script first on PATH plays the host: it answers worker_probe, and for worker_sync it sends
 * the lines a test gives it and logs the lines the leader sends. The clock is a manual one, so no test waits for a real interval.
 * Each test runs with HOME, USERPROFILE and OMC_HOME in a temporary directory.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { userSshHostsPath } from '../../lib/ssh-hosts.js';
import { readRemoteLink } from '../remote-link.js';
import { type BridgeClock, syncRemoteWorker } from '../remote-bridge.js';
import { remoteWorkerId } from '../remote-protocol.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';

const SKIP_ON_WINDOWS = process.platform === 'win32';
const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'PATH', 'OMC_TEAM_REMOTE_HOME', 'FAKE_SSH_LINES', 'FAKE_SSH_LOG', 'FAKE_SSH_PROBE', 'FAKE_SSH_COUNT', 'FAKE_SSH_DROP_FIRST'] as const;
const TEAM = 'bridge-team';
const WORKER = 'worker-1';
const WORKER_ID = remoteWorkerId(TEAM, WORKER, 'instance-bridge');
const HOST_ID = '6f1c2b3a-0000-4000-8000-000000000001';
const START = Date.parse('2027-01-01T00:00:00.000Z');
const ATTEMPT = 'attempt-1';
const API_ID = '3b1f7c2e-1111-4222-8333-444455556666';
const RETRY_MS = 1000;
const PROGRESS_MS = 7000;

let base = '';
const saved = new Map<string, string | undefined>();

/** The fake ssh. The first line of a connection names the operation; worker_sync plays the host lines of FAKE_SSH_LINES. */
const FAKE_SSH = [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  '',
  'function log(text) {',
  '  fs.appendFileSync(process.env.FAKE_SSH_LOG, text);',
  '}',
  'let head = null;',
  "let pending = '';",
  "process.stdin.on('data', (chunk) => {",
  '  if (head !== null) {',
  "    log(chunk.toString('utf8'));",
  '    return;',
  '  }',
  "  pending += chunk.toString('utf8');",
  "  const end = pending.indexOf('\\n');",
  '  if (end === -1) return;',
  '  head = JSON.parse(pending.slice(0, end));',
  '  const rest = pending.slice(end + 1);',
  "  pending = '';",
  "  if (head.op === 'worker_probe') {",
  "    process.stdout.write(process.env.FAKE_SSH_PROBE + '\\n', () => process.exit(0));",
  '    return;',
  '  }',
  "  if (head.op !== 'worker_sync') process.exit(2);",
  "  const count = fs.existsSync(process.env.FAKE_SSH_COUNT) ? Number(fs.readFileSync(process.env.FAKE_SSH_COUNT, 'utf8')) : 0;",
  '  fs.writeFileSync(process.env.FAKE_SSH_COUNT, String(count + 1));',
  "  if (process.env.FAKE_SSH_DROP_FIRST === '1' && count === 0) process.exit(1);",
  "  for (const line of JSON.parse(fs.readFileSync(process.env.FAKE_SSH_LINES, 'utf8'))) process.stdout.write(line + '\\n');",
  '  log(rest);',
  '});',
  "process.stdin.on('end', () => {",
  "  if (head !== null && head.op === 'worker_sync') log('input_ended\\n');",
  '  process.exit(0);',
  '});',
  '',
].join('\n');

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

/** Waits until `ready` holds. The bridge sets its timers after its first file reads, so a test waits for them here. */
async function until(ready: () => boolean): Promise<void> {
  for (let tries = 0; tries < 10_000; tries += 1) {
    if (ready()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('the bridge did not reach the expected timer');
}

/** The host lines of the fake for one connection. Each is an object, written as one JSON line. */
function hostLines(lines: object[]): void {
  writeFileSync(join(base, 'lines.json'), JSON.stringify(lines.map((line) => JSON.stringify(line))));
}

function state(fields: { run: number; alive: boolean; drained: boolean; exit?: { code: number | null; reason: string } }): object {
  return {
    event: 'state',
    launch_attempt_id: fields.run > 0 ? ATTEMPT : '',
    head: '',
    dirty: false,
    now: new Date(START).toISOString(),
    ...fields,
  };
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
  process.env.FAKE_SSH_LINES = join(base, 'lines.json');
  process.env.FAKE_SSH_PROBE = JSON.stringify({ event: 'worker_probe', protocol: 1, omc_version: 'test', host_id: HOST_ID, base: null, warnings: [] });
  delete process.env.FAKE_SSH_DROP_FIRST;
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
    const args = Buffer.from(JSON.stringify({ team_name: TEAM, from_worker: WORKER })).toString('base64');
    hostLines([
      { event: 'api', seq: 1, id: API_ID, op: 'create-task', part: 0, parts: 1, data: args },
      state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } }),
    ]);
    const { clock } = manualClock();

    await syncRemoteWorker(writeSpec(), { cwd: base, clock });

    const reply = sentLines().find((line) => line !== 'input_ended' && line.event === 'reply');
    expect(reply).toMatchObject({ event: 'reply', id: API_ID, part: 0, parts: 1 });
    const envelope = JSON.parse(Buffer.from(String((reply as Record<string, unknown>).data), 'base64').toString('utf8')) as Record<string, unknown>;
    expect(envelope).toMatchObject({ ok: false, error: { code: 'op_not_allowed' } });
  });

  it('opens the connection again after a lost one, once the retry pause has passed', async () => {
    process.env.FAKE_SSH_DROP_FIRST = '1';
    hostLines([state({ run: 1, alive: false, drained: true, exit: { code: 0, reason: 'agent_exited' } })]);
    const { clock, fire, active, cancelled } = manualClock();

    const run = syncRemoteWorker(writeSpec(), { cwd: base, clock });
    // The scan timer of the lost connection is cancelled, and the retry is the one timer of the pause that is waiting.
    await until(() => active(RETRY_MS) && cancelled(RETRY_MS));
    expect(fire(RETRY_MS)).toBe(true);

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
});
