/**
 * Tests of the panel program of a remote worker. A fake ssh script first on PATH plays the host: it answers the short calls, stores each
 * file the leader sends in its sync, starts the agent, and runs the screen at once. The fake logs every call in order, so a test checks
 * what was started before what. Each test runs with HOME, USERPROFILE and OMC_HOME in a temporary directory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { teamCommand } from '../../cli/commands/team.js';
import { userSshHostsPath } from '../../lib/ssh-hosts.js';
import { firstOccurrence, REMOTE_ATTACH_LIMITS, type RemoteAttachLimits, runRemoteAttach } from '../remote-attach.js';
import type * as Bridge from '../remote-bridge.js';
import { syncRemoteWorker } from '../remote-bridge.js';
import { readRemoteLink, type RemoteLinkRecord, writeRemoteLink } from '../remote-link.js';
import { remoteWorkerId } from '../remote-protocol.js';
import { REMOTE_START_LIMITS, remoteEvidenceFailureReason, waitForRemoteStart } from '../runtime-v2.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';

// The real sync runs, but a test can make it report a held verdict before it starts.
vi.mock('../remote-bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Bridge>();
  return { ...actual, syncRemoteWorker: vi.fn(actual.syncRemoteWorker) };
});

const SKIP_ON_WINDOWS = process.platform === 'win32';
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'PATH',
  'OMC_WORKER_LAUNCH_ATTEMPT_ID',
  'OMC_TEAM_LEADER_CWD',
  'FAKE_ATTACH_LOG',
  'FAKE_ATTACH_PROBE',
  'FAKE_ATTACH_DOWN',
  'FAKE_ATTACH_FATAL',
  'FAKE_ATTACH_DRAIN',
  'FAKE_ATTACH_ALIVE',
  'FAKE_ATTACH_ATTEMPT',
  'FAKE_ATTACH_DRAIN_ON_SCREEN',
  'FAKE_ATTACH_SCREEN_END',
  'FAKE_ATTACH_DROP',
  'FAKE_ATTACH_START_ERROR',
  'FAKE_ATTACH_STALE_RUN',
  'FAKE_ATTACH_ADOPTED',
  'FAKE_ATTACH_ENDED_RUN',
  'FAKE_ATTACH_EXIT',
  'FAKE_ATTACH_PREPARE_ERROR',
  'FAKE_ATTACH_PREPARE_LOST',
  'FAKE_ATTACH_START_LOST',
  'FAKE_ATTACH_START_LOST_ALWAYS',
  'FAKE_ATTACH_SYNC_DOWN',
  'FAKE_ATTACH_IGNORE_TERM',
] as const;
const TEAM = 'attach-team';
const WORKER = 'worker-2';
const WORKER_ID = remoteWorkerId(TEAM, WORKER, 'instance-attach');
const HOST_ID = '6f1c2b3a-0000-4000-8000-000000000002';
const ATTEMPT = 'attempt-2';
const EXPECTED = 'attempt-old';
const TEST_MS = 20_000;
/** Limits the panel never reaches in these tests, with a short pause between the asks of a lost reply. */
const QUICK_LIMITS: RemoteAttachLimits = { linkMs: 10_000, startMs: 10_000, retryMs: 20 };
/** Limits for a host that stays unreachable: the panel gives up in well under a second. */
const SHORT_LIMITS: RemoteAttachLimits = { linkMs: 300, startMs: 300, retryMs: 20 };
/** Limits for a start that loses every reply: the sync connects first, then the start has five seconds. */
const STARTUP_LIMITS: RemoteAttachLimits = { linkMs: 10_000, startMs: 5_000, retryMs: 20 };

let base = '';
const saved = new Map<string, string | undefined>();

/**
 * The fake ssh. A call with -tt is the screen: it logs `screen` and ends, and logs `screen_stopped` when the panel kills it. Any other call
 * reads its request line, then logs the operation. Both kinds end once the test's directory is gone, so a failed assertion leaves none running.
 * worker_sync sends its first state with no run, stores each file line on its last part, and sends a drained state once the drain file
 * exists; it logs `input_ended` when the leader closes its input.
 */
const FAKE_SSH = [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  "const path = require('path');",
  'const env = process.env;',
  'function log(text) {',
  "  fs.appendFileSync(env.FAKE_ATTACH_LOG, text + '\\n');",
  '}',
  '// The test removes its directory when it ends, so a fake left running by a failed assertion ends here.',
  'function testOver() {',
  '  return !fs.existsSync(path.dirname(env.FAKE_ATTACH_LOG));',
  '}',
  "if (process.argv.includes('-tt')) {",
  "  process.on('SIGTERM', () => {",
  "    if (env.FAKE_ATTACH_IGNORE_TERM !== undefined) {",
  "      log('screen_term_ignored');",
  '      return;',
  '    }',
  "    log('screen_stopped');",
  '    process.exit(0);',
  '  });',
  "  log('screen');",
  "  if (env.FAKE_ATTACH_DRAIN_ON_SCREEN === '1') fs.writeFileSync(env.FAKE_ATTACH_DRAIN, '');",
  "  if (env.FAKE_ATTACH_SCREEN_END === undefined) setTimeout(() => process.exit(0), 50);",
  '  else {',
  '    const timer = setInterval(() => {',
  '      if (testOver()) process.exit(1);',
  '      if (!fs.existsSync(env.FAKE_ATTACH_SCREEN_END)) return;',
  '      clearInterval(timer);',
  "      fs.rmSync(env.FAKE_ATTACH_SCREEN_END);",
  '      process.exit(0);',
  '    }, 20);',
  '  }',
  '} else {',
  "  process.on('SIGTERM', () => {",
  "    if (head?.op === 'worker_sync') log('sync_stopped');",
  '    process.exit(0);',
  '  });',
  '  let head;',
  "  let pending = '';",
  "  const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
  "  const reply = (value) => process.stdout.write(JSON.stringify(value) + '\\n', () => process.exit(0));",
  '  const state = (fields) => ({',
  "    event: 'state',",
  "    launch_attempt_id: fields.run > 0 ? env.FAKE_ATTACH_ATTEMPT : '',",
  "    head: '',",
  '    dirty: false,',
  '    now: new Date().toISOString(),',
  '    ...fields,',
  '  });',
  '  const onLine = (line) => {',
  "    if (line.event === 'file' && line.part === line.parts - 1) {",
  "      log('file ' + line.path);",
  "      send({ event: 'stored', path: line.path, sha256: line.sha256 });",
  '    }',
  '  };',
  '  const start = () => {',
  '    log(head.op);',
  "    if (env.FAKE_ATTACH_DOWN !== undefined && fs.existsSync(env.FAKE_ATTACH_DOWN)) process.exit(1);",
  "    if (head.op === 'worker_sync' && env.FAKE_ATTACH_SYNC_DOWN !== undefined && fs.existsSync(env.FAKE_ATTACH_SYNC_DOWN)) process.exit(1);",
  "    if (head.op === 'worker_probe') return reply(JSON.parse(env.FAKE_ATTACH_PROBE));",
  "    if (head.op === 'worker_prepare' && env.FAKE_ATTACH_PREPARE_LOST !== undefined && !fs.existsSync(env.FAKE_ATTACH_PREPARE_LOST)) {",
  "      fs.writeFileSync(env.FAKE_ATTACH_PREPARE_LOST, '');",
  '      process.exit(1);',
  '    }',
  "    if (head.op === 'worker_prepare' && env.FAKE_ATTACH_PREPARE_ERROR === '1') return reply({ event: 'error', code: 'prepare_refused', message: 'the host refuses to prepare the worker' });",
  "    if (head.op === 'worker_prepare') return reply({ event: 'prepared', worker_id: head.worker_id });",
  "    if (head.op === 'worker_start') {",
  "      log('attempt ' + head.launch_attempt_id);",
  "      if (head.resume_session_id !== undefined) log('resume ' + head.resume_session_id);",
  "      // The first start loses its reply: the host may have started the agent, and the panel asks again.",
  "      if (env.FAKE_ATTACH_START_LOST !== undefined && !fs.existsSync(env.FAKE_ATTACH_START_LOST)) {",
  "        fs.writeFileSync(env.FAKE_ATTACH_START_LOST, '');",
  '        process.exit(1);',
  '      }',
  "      if (env.FAKE_ATTACH_START_LOST_ALWAYS === '1') process.exit(1);",
  "      if (env.FAKE_ATTACH_START_ERROR === '1') return reply({ event: 'error', code: 'agent_unavailable', message: 'no agent can start on the host' });",
  "      if (head.expect_attempt_id !== undefined && env.FAKE_ATTACH_ALIVE === '0') return reply(state({ run: 0, alive: false, drained: false }));",
  "      if (env.FAKE_ATTACH_ENDED_RUN !== undefined) return reply(state({ run: 1, alive: false, drained: false, launch_attempt_id: env.FAKE_ATTACH_ENDED_RUN }));",
  "      if (env.FAKE_ATTACH_ALIVE === 'ended') return reply(state({ run: 1, alive: false, drained: false }));",
  "      if (env.FAKE_ATTACH_ADOPTED !== undefined) return reply(state({ run: 1, alive: true, drained: false, launch_attempt_id: env.FAKE_ATTACH_ADOPTED }));",
  '      return reply(state({ run: 1, alive: true, drained: false }));',
  '    }',
  "    if (head.op === 'worker_sync') {",
  "      if (env.FAKE_ATTACH_ADOPTED !== undefined) send(state({ run: 1, alive: true, drained: false, launch_attempt_id: env.FAKE_ATTACH_ADOPTED }));",
  "      else if (env.FAKE_ATTACH_STALE_RUN !== undefined) send(state({ run: 1, alive: false, drained: true, launch_attempt_id: env.FAKE_ATTACH_STALE_RUN, exit: { code: 0, reason: 'agent_exited' } }));",
  "      else send(state({ run: 0, alive: false, drained: false }));",
  "      log('state_sent');",
  '      const timer = setInterval(() => {',
  '        if (testOver()) process.exit(1);',
  "        if (env.FAKE_ATTACH_DROP !== undefined && fs.existsSync(env.FAKE_ATTACH_DROP)) {",
  '          fs.rmSync(env.FAKE_ATTACH_DROP);',
  '          process.exit(1);',
  '        }',
  "        if (env.FAKE_ATTACH_FATAL !== undefined && fs.existsSync(env.FAKE_ATTACH_FATAL)) {",
  '          clearInterval(timer);',
  "          send({ event: 'error', code: 'worker_not_found', message: 'the host has no such worker' });",
  '          return;',
  '        }',
  '        if (!fs.existsSync(env.FAKE_ATTACH_DRAIN)) return;',
  "        if (env.FAKE_ATTACH_ENDED_RUN !== undefined) {",
  "          // The host repeats the drained state on each tick, so a sync that adopts the run after it still sees it.",
  "          send(state({ run: 1, alive: false, drained: true, launch_attempt_id: env.FAKE_ATTACH_ENDED_RUN, exit: { code: 0, reason: 'agent_exited' } }));",
  '          return;',
  '        }',
  '        clearInterval(timer);',
  "        send(state({ run: 1, alive: false, drained: true, launch_attempt_id: env.FAKE_ATTACH_ADOPTED ?? env.FAKE_ATTACH_ATTEMPT, exit: { code: Number(env.FAKE_ATTACH_EXIT || '0'), reason: 'agent_exited' } }));",
  '      }, 20);',
  '      return;',
  '    }',
  "    reply({ event: 'error', code: 'unsupported_op', message: 'the fake host does not know the operation' });",
  '  };',
  "  process.stdin.on('data', (chunk) => {",
  "    pending += chunk.toString('utf8');",
  "    for (let end = pending.indexOf('\\n'); end !== -1; end = pending.indexOf('\\n')) {",
  '      const text = pending.slice(0, end);',
  '      pending = pending.slice(end + 1);',
  '      if (head === undefined) {',
  '        head = JSON.parse(text);',
  '        start();',
  '      } else {',
  '        onLine(JSON.parse(text));',
  '      }',
  '    }',
  '  });',
  "  process.stdin.on('end', () => {",
  "    if (head !== undefined && head.op === 'worker_sync') log('input_ended');",
  '    process.exit(0);',
  '  });',
  '}',
  '',
].join('\n');

/** The calls the fake host logged, in order: an operation name, `file <path>`, `screen` or `input_ended`. */
function logLines(): string[] {
  const path = join(base, 'ssh.log');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((line) => line !== '');
}

/** Waits until the fake host has logged `text`. */
async function untilLogHas(text: string): Promise<void> {
  for (let tries = 0; tries < 500; tries += 1) {
    if (logLines().includes(text)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the fake host did not log ${text}`);
}

/** Ends the panel of a test, also when an assertion failed first: the fake host drains its run, the screen ends, and the panel is awaited. */
async function finishRun(run: Promise<number>): Promise<void> {
  writeFileSync(join(base, 'drain'), '');
  writeFileSync(join(base, 'screen-end'), '');
  await run;
}

/** Makes the test's stdout a terminal for the panel. The returned function restores the property it changed. */
function fakeStdoutTerminal(): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  return () => {
    if (descriptor === undefined) Reflect.deleteProperty(process.stdout, 'isTTY');
    else Object.defineProperty(process.stdout, 'isTTY', descriptor);
  };
}

/** Makes the test's stdin a terminal for the panel. The returned function restores the stdin properties it changed. */
function fakeTerminal(): () => void {
  const stdin = process.stdin;
  const saved = ['isTTY', 'setRawMode'].map((name) => [name, Object.getOwnPropertyDescriptor(stdin, name)] as const);
  Object.defineProperty(stdin, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(stdin, 'setRawMode', { value: () => undefined, configurable: true });
  return () => {
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) Reflect.deleteProperty(stdin, name);
      else Object.defineProperty(stdin, name, descriptor);
    }
  };
}

/** Waits until the link of the worker is recorded as ended. The sync records its end without waiting for the write, so a test reads the link after this. */
async function untilLinkEnded(): Promise<void> {
  for (let tries = 0; tries < 500; tries += 1) {
    if ((await readRemoteLink(TEAM, WORKER, base))?.state === 'ended') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the link of the worker was not recorded as ended');
}

/** Waits until the link of the worker is recorded in `state`, with a `since` later than `after` when it is given. Returns the record. */
async function untilLinkRecorded(state: 'connected' | 'reconnecting', after = ''): Promise<RemoteLinkRecord> {
  for (let tries = 0; tries < 500; tries += 1) {
    const link = await readRemoteLink(TEAM, WORKER, base);
    if (link?.state === state && link.since > after) return link;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the link of the worker was not recorded as ${state}`);
}

/** Records a link that is live: the agent of the attempt has started and its sync still writes the link. */
async function writeLiveLink(): Promise<void> {
  await writeRemoteLink(TEAM, WORKER, base, {
    host: 'build',
    state: 'connected',
    since: new Date().toISOString(),
    launch_attempt_id: ATTEMPT,
    fetched_head: null,
    last_error: null,
    started: true,
  });
}

/** Writes the leader's state of the team: one remote worker with its launch attempt, and the files the leader sends from it. */
function writeTeam(remote: boolean): void {
  const root = teamStateRoot(base, TEAM);
  for (const dir of ['tasks', 'mailbox', 'events', `workers/${WORKER}`]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(absPath(base, TeamPaths.config(TEAM)), JSON.stringify({
    instance_id: 'instance-attach',
    name: TEAM,
    task: 'attach',
    agent_type: 'executor',
    worker_count: 1,
    max_workers: 20,
    tmux_session: 'attach-session',
    workers: [{
      name: WORKER,
      index: 1,
      role: 'executor',
      worker_cli: 'claude',
      assigned_tasks: [],
      launch_attempt_id: ATTEMPT,
      worktree_path: join(base, 'worktree'),
      ...(remote ? { remote: { host: 'build', workspace: '/home/build/repo', worker_id: WORKER_ID } } : {}),
    }],
    created_at: new Date().toISOString(),
    next_task_id: 1,
  }, null, 2));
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
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-attach-')));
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
  delete process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID;
  delete process.env.OMC_TEAM_LEADER_CWD;
  delete process.env.FAKE_ATTACH_ALIVE;
  delete process.env.FAKE_ATTACH_DRAIN_ON_SCREEN;
  delete process.env.FAKE_ATTACH_SCREEN_END;
  delete process.env.FAKE_ATTACH_DROP;
  delete process.env.FAKE_ATTACH_START_ERROR;
  delete process.env.FAKE_ATTACH_STALE_RUN;
  delete process.env.FAKE_ATTACH_ADOPTED;
  delete process.env.FAKE_ATTACH_ENDED_RUN;
  delete process.env.FAKE_ATTACH_EXIT;
  delete process.env.FAKE_ATTACH_PREPARE_ERROR;
  delete process.env.FAKE_ATTACH_PREPARE_LOST;
  delete process.env.FAKE_ATTACH_DOWN;
  delete process.env.FAKE_ATTACH_FATAL;
  delete process.env.FAKE_ATTACH_START_LOST;
  delete process.env.FAKE_ATTACH_START_LOST_ALWAYS;
  delete process.env.FAKE_ATTACH_SYNC_DOWN;
  delete process.env.FAKE_ATTACH_IGNORE_TERM;
  process.env.FAKE_ATTACH_LOG = join(base, 'ssh.log');
  process.env.FAKE_ATTACH_DRAIN = join(base, 'drain');
  process.env.FAKE_ATTACH_ATTEMPT = ATTEMPT;
  process.env.FAKE_ATTACH_PROBE = JSON.stringify({ event: 'worker_probe', protocol: 2, omc_version: 'test', host_id: HOST_ID, base: null, warnings: [] });
  mkdirSync(dirname(userSshHostsPath()), { recursive: true });
  writeFileSync(userSshHostsPath(), JSON.stringify([{ name: 'build', host: 'build.example.invalid' }]));
  writeTeam(true);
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

describe.skipIf(SKIP_ON_WINDOWS)('runRemoteAttach', () => {
  it('starts the agent only after the first sync has stored the files, shows the screen, and ends with the run', async () => {
    process.env.FAKE_ATTACH_DRAIN_ON_SCREEN = '1';

    const code = await runRemoteAttach(writeSpec(), base);

    expect(code).toBe(0);
    const lines = logLines();
    const lastFile = lines.reduce((last, line, index) => (line.startsWith('file ') ? index : last), -1);
    expect(lastFile).toBeGreaterThan(-1);
    expect(lines.indexOf('worker_probe')).toBeLessThan(lines.indexOf('worker_prepare'));
    expect(lines.indexOf('worker_prepare')).toBeLessThan(lines.indexOf('worker_sync'));
    expect(lastFile).toBeLessThan(lines.indexOf('worker_start'));
    expect(lines.indexOf('worker_start')).toBeLessThan(lines.indexOf('screen'));
    expect(lines).toContain('input_ended');
  }, TEST_MS);

  it('starts nothing when the host answers with another host id', async () => {
    process.env.FAKE_ATTACH_PROBE = JSON.stringify({ event: 'worker_probe', protocol: 2, omc_version: 'test', host_id: 'another-host', base: null, warnings: [] });

    const code = await runRemoteAttach(writeSpec(), base);

    expect(code).toBe(1);
    expect(logLines()).toEqual(['worker_probe']);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      last_error: 'the host of this worker has changed',
    });
  }, TEST_MS);

  it('contacts no host when the worker of the team is not this remote worker, and records why the link ended', async () => {
    writeTeam(false);

    const code = await runRemoteAttach(writeSpec(), base);

    expect(code).toBe(1);
    expect(logLines()).toEqual([]);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      last_error: 'the worker of the team is not this remote worker',
    });
  }, TEST_MS);

  it('records why the link ended when the ssh host of the spec is not in the registry', async () => {
    writeFileSync(userSshHostsPath(), '[]');

    const code = await runRemoteAttach(writeSpec(), base);

    expect(code).toBe(1);
    expect(logLines()).toEqual([]);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      last_error: 'no ssh host named build is in the registry',
    });
  }, TEST_MS);

  it('keeps the limits of the panel below the limits the leader waits for a start', () => {
    expect(REMOTE_ATTACH_LIMITS.linkMs).toBeLessThan(REMOTE_START_LIMITS.linkMs);
    expect(REMOTE_ATTACH_LIMITS.startMs).toBeLessThan(REMOTE_START_LIMITS.startMs);
  });

  it('refuses a spec whose initial prompt is not text, before any host is contacted', async () => {
    const code = await runRemoteAttach(writeSpec({ initial_prompt: 5 }), base);

    expect(code).toBe(1);
    expect(logLines()).toEqual([]);
  }, TEST_MS);

  it('stops the sync and fails when no agent of the attempt is running', async () => {
    process.env.FAKE_ATTACH_ALIVE = '0';

    try {
      const code = await runRemoteAttach(writeSpec({ expect_attempt_id: EXPECTED }), base);

      expect(code).toBe(1);
      expect(logLines()).toContain('worker_start');
      expect(logLines()).not.toContain('screen');
      expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ host: 'build', state: 'ended', launch_attempt_id: ATTEMPT });
      await untilLogHas('sync_stopped');
    } finally {
      writeFileSync(join(base, 'drain'), '');
    }
  }, TEST_MS);

  it('stops the sync and fails when the host refuses the start', async () => {
    process.env.FAKE_ATTACH_START_ERROR = '1';

    try {
      const code = await runRemoteAttach(writeSpec(), base);

      expect(code).toBe(1);
      expect(logLines().filter((line) => line === 'worker_start')).toHaveLength(1);
      expect(logLines()).not.toContain('screen');
      expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ state: 'ended', last_error: 'no agent can start on the host' });
      await untilLogHas('sync_stopped');
    } finally {
      writeFileSync(join(base, 'drain'), '');
    }
  }, TEST_MS);

  it('starts the agent after the host reports a finished run of an old attempt', async () => {
    process.env.FAKE_ATTACH_STALE_RUN = EXPECTED;
    process.env.FAKE_ATTACH_DRAIN_ON_SCREEN = '1';

    const code = await runRemoteAttach(writeSpec(), base);

    expect(code).toBe(0);
    const lines = logLines();
    expect(lines).toContain('worker_start');
    expect(lines.indexOf('worker_start')).toBeLessThan(lines.indexOf('screen'));
  }, TEST_MS);

  it('ends with the exit code of an adopted agent of an older attempt once the host has drained its run', async () => {
    process.env.FAKE_ATTACH_ADOPTED = EXPECTED;
    process.env.FAKE_ATTACH_EXIT = '3';

    const run = runRemoteAttach(writeSpec({ expect_attempt_id: EXPECTED }), base);
    try {
      await untilLogHas('screen');
    } finally {
      await finishRun(run);
    }

    expect(await run).toBe(3);
    expect(logLines()).toContain('worker_start');
  }, TEST_MS);

  it('ends with the exit code of the agent once the host has drained its run', async () => {
    process.env.FAKE_ATTACH_ALIVE = 'ended';
    process.env.FAKE_ATTACH_EXIT = '3';

    const run = runRemoteAttach(writeSpec(), base);
    try {
      await untilLogHas('worker_start');
    } finally {
      await finishRun(run);
    }

    expect(await run).toBe(3);
    expect(logLines()).not.toContain('screen');
  }, TEST_MS);

  it('keeps the sync of an ended run of another attempt until the host drains it, then fails the start', async () => {
    process.env.FAKE_ATTACH_ENDED_RUN = EXPECTED;

    const run = runRemoteAttach(writeSpec({ expect_attempt_id: EXPECTED }), base, QUICK_LIMITS);
    try {
      await untilLogHas('worker_start');
      // Nothing stops the sync before the host has drained the run: a stop would be logged within this pause.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(logLines()).not.toContain('sync_stopped');
    } finally {
      await finishRun(run);
    }

    expect(await run).toBe(1);
    expect(logLines()).toContain('input_ended');
    expect(logLines()).not.toContain('screen');
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      run_exit: 'agent_exited',
      last_error: `no agent of attempt ${ATTEMPT} is running for ${WORKER}`,
    });
  }, TEST_MS);

  it('starts the agent of the host with the conversation the spec resumes', async () => {
    process.env.FAKE_ATTACH_DRAIN_ON_SCREEN = '1';

    const code = await runRemoteAttach(writeSpec({ resume_session_id: 'session-resume-1' }), base);

    expect(code).toBe(0);
    expect(logLines()).toContain('resume session-resume-1');
  }, TEST_MS);

  it('records the host refusal of the prepare as the reason the link ended', async () => {
    process.env.FAKE_ATTACH_PREPARE_ERROR = '1';

    const code = await runRemoteAttach(writeSpec(), base);

    expect(code).toBe(1);
    expect(logLines()).toEqual(['worker_probe', 'worker_prepare']);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      last_error: 'the host refuses to prepare the worker',
    });
  }, TEST_MS);

  it('asks the probe and the prepare again while the host is unreachable, and starts once it answers', async () => {
    writeFileSync(join(base, 'down'), '');
    process.env.FAKE_ATTACH_DOWN = join(base, 'down');
    process.env.FAKE_ATTACH_DRAIN_ON_SCREEN = '1';

    const run = runRemoteAttach(writeSpec(), base, QUICK_LIMITS);
    try {
      await until(() => logLines().filter((line) => line === 'worker_probe').length >= 2);
    } catch (error) {
      await finishRun(run);
      throw error;
    }
    rmSync(join(base, 'down'));

    expect(await run).toBe(0);
    const lines = logLines();
    expect(lines.indexOf('worker_start')).toBeGreaterThan(-1);
    expect(lines.indexOf('worker_start')).toBeLessThan(lines.indexOf('screen'));
  }, TEST_MS);

  it('ends the link with the reason when the host stays unreachable past the limit', async () => {
    writeFileSync(join(base, 'down'), '');
    process.env.FAKE_ATTACH_DOWN = join(base, 'down');

    const code = await runRemoteAttach(writeSpec(), base, SHORT_LIMITS);

    expect(code).toBe(1);
    expect(logLines()).not.toContain('worker_start');
    const link = await readRemoteLink(TEAM, WORKER, base);
    expect(link).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      last_error: expect.stringMatching(/^the host did not answer/),
    });
    // The leader reads the same reason from the link, so its start ends with the reason and not with its timeout.
    expect(await waitForRemoteStart(TEAM, WORKER, base, ATTEMPT, { linkMs: 0, startMs: 0 })).toEqual({
      outcome: 'ended',
      reason: link?.last_error,
    });
  }, TEST_MS);

  it('ends the link of a reattach with the reason when the host stays unreachable past the limit', async () => {
    writeFileSync(join(base, 'down'), '');
    process.env.FAKE_ATTACH_DOWN = join(base, 'down');

    const code = await runRemoteAttach(writeSpec({ expect_attempt_id: ATTEMPT }), base, SHORT_LIMITS);

    expect(code).toBe(1);
    expect(logLines()).not.toContain('worker_start');
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      last_error: expect.stringMatching(/^the host did not answer/),
    });
  }, TEST_MS);

  it('keeps the live link of the same attempt when a panel started by hand fails before it starts', async () => {
    await writeLiveLink();
    const live = await readRemoteLink(TEAM, WORKER, base);
    expect(live).toMatchObject({ state: 'connected', launch_attempt_id: ATTEMPT, started: true });
    writeFileSync(join(base, 'down'), '');
    process.env.FAKE_ATTACH_DOWN = join(base, 'down');

    const code = await runRemoteAttach(writeSpec(), base, SHORT_LIMITS);

    expect(code).toBe(1);
    expect(logLines()).not.toContain('worker_start');
    expect(await readRemoteLink(TEAM, WORKER, base)).toEqual(live);
  }, TEST_MS);

  it('records the reason of a reattach over a live link, so the leader does not wait for it', async () => {
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = ATTEMPT;
    await writeLiveLink();
    writeFileSync(join(base, 'down'), '');
    process.env.FAKE_ATTACH_DOWN = join(base, 'down');

    const code = await runRemoteAttach(writeSpec({ expect_attempt_id: ATTEMPT }), base, SHORT_LIMITS);

    expect(code).toBe(1);
    expect(logLines()).not.toContain('worker_start');
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      last_error: expect.stringMatching(/^the host did not answer/),
    });
  }, TEST_MS);

  it('keeps the live link when a panel started by hand with an expected attempt fails before it starts', async () => {
    await writeLiveLink();
    const live = await readRemoteLink(TEAM, WORKER, base);
    writeFileSync(join(base, 'down'), '');
    process.env.FAKE_ATTACH_DOWN = join(base, 'down');

    const code = await runRemoteAttach(writeSpec({ expect_attempt_id: ATTEMPT }), base, SHORT_LIMITS);

    expect(code).toBe(1);
    expect(logLines()).not.toContain('worker_start');
    expect(await readRemoteLink(TEAM, WORKER, base)).toEqual(live);
  }, TEST_MS);

  it('keeps the held verdicts and their reason through a failed start and a later start', async () => {
    const verdicts = [{ path: 'out/verdict.json', sha256: 'b'.repeat(64), head: 'c'.repeat(40) }];
    await writeRemoteLink(TEAM, WORKER, base, {
      host: 'build',
      state: 'reconnecting',
      since: new Date().toISOString(),
      launch_attempt_id: ATTEMPT,
      fetched_head: null,
      last_error: null,
      held: 'the branch is held',
      held_verdicts: verdicts,
    });
    writeFileSync(join(base, 'down'), '');
    process.env.FAKE_ATTACH_DOWN = join(base, 'down');

    expect(await runRemoteAttach(writeSpec(), base, SHORT_LIMITS)).toBe(1);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      held: 'the branch is held',
      held_verdicts: verdicts,
    });

    rmSync(join(base, 'down'));
    const run = runRemoteAttach(writeSpec(), base, QUICK_LIMITS);
    try {
      await untilLogHas('screen');
      expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
        launch_attempt_id: ATTEMPT,
        held: 'the branch is held',
        held_verdicts: verdicts,
      });
    } finally {
      await finishRun(run);
    }
    expect(await run).toBe(0);
  }, TEST_MS);

  it('does not carry the held reason or the refusals of another attempt into the record of a failed start', async () => {
    const verdicts = [{ path: 'out/verdict.json', sha256: 'b'.repeat(64), head: 'c'.repeat(40) }];
    await writeRemoteLink(TEAM, WORKER, base, {
      host: 'build',
      state: 'ended',
      since: new Date().toISOString(),
      launch_attempt_id: 'attempt-1',
      fetched_head: null,
      last_error: 'the merge failed',
      held: 'the branch is held',
      held_verdicts: verdicts,
      rejected_verdicts: [{ path: 'out/verdict.json', sha256: 'd'.repeat(64), reason: 'the merge failed' }],
      dropped_verdicts: [{ path: 'out/verdict.json', sha256: 'e'.repeat(64), reason: 'the host drained without sending its bytes' }],
    });
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = ATTEMPT;
    process.env.FAKE_ATTACH_PREPARE_ERROR = '1';

    expect(await runRemoteAttach(writeSpec(), base, QUICK_LIMITS)).toBe(1);
    const link = await readRemoteLink(TEAM, WORKER, base);
    expect(link).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      held_verdicts: verdicts,
      last_error: 'the host refuses to prepare the worker',
    });
    expect(link).not.toHaveProperty('held');
    expect(link).not.toHaveProperty('rejected_verdicts');
    expect(link).not.toHaveProperty('dropped_verdicts');
  }, TEST_MS);

  it('keeps the refusals and the dropped verdicts of the attempt a reattach follows in the record of a failed start', async () => {
    const refused = [{ path: 'out/verdict.json', sha256: 'd'.repeat(64), reason: 'the merge failed' }];
    const dropped = [{ path: 'out/verdict.json', sha256: 'e'.repeat(64), reason: 'the host drained without sending its bytes' }];
    await writeRemoteLink(TEAM, WORKER, base, {
      host: 'build',
      state: 'ended',
      since: new Date().toISOString(),
      launch_attempt_id: 'attempt-1',
      fetched_head: null,
      last_error: 'the merge failed',
      rejected_verdicts: refused,
      dropped_verdicts: dropped,
    });
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = ATTEMPT;
    process.env.FAKE_ATTACH_PREPARE_ERROR = '1';

    expect(await runRemoteAttach(writeSpec({ expect_attempt_id: 'attempt-3' }), base, QUICK_LIMITS)).toBe(1);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      rejected_verdicts: refused,
      dropped_verdicts: dropped,
      last_error: 'the host refuses to prepare the worker',
    });
  }, TEST_MS);

  it('keeps the held reason and the refusals of the same attempt in the record of a failed start', async () => {
    const verdicts = [{ path: 'out/verdict.json', sha256: 'b'.repeat(64), head: 'c'.repeat(40) }];
    const refused = [{ path: 'out/verdict.json', sha256: 'd'.repeat(64), reason: 'the merge failed' }];
    await writeRemoteLink(TEAM, WORKER, base, {
      host: 'build',
      state: 'ended',
      since: new Date().toISOString(),
      launch_attempt_id: ATTEMPT,
      fetched_head: null,
      last_error: 'the merge failed',
      held: 'the branch is held',
      held_verdicts: verdicts,
      rejected_verdicts: refused,
    });
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = ATTEMPT;
    process.env.FAKE_ATTACH_PREPARE_ERROR = '1';

    expect(await runRemoteAttach(writeSpec(), base, QUICK_LIMITS)).toBe(1);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      held: 'the branch is held',
      held_verdicts: verdicts,
      rejected_verdicts: refused,
      last_error: 'the host refuses to prepare the worker',
    });
  }, TEST_MS);

  it('keeps the dropped verdicts of the same attempt in the record of a failed start', async () => {
    const dropped = [{ path: 'out/verdict.json', sha256: 'e'.repeat(64), reason: 'the host drained without sending its bytes' }];
    await writeRemoteLink(TEAM, WORKER, base, {
      host: 'build',
      state: 'ended',
      since: new Date().toISOString(),
      launch_attempt_id: ATTEMPT,
      fetched_head: null,
      last_error: 'terminated',
      dropped_verdicts: dropped,
    });
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = ATTEMPT;
    process.env.FAKE_ATTACH_PREPARE_ERROR = '1';

    expect(await runRemoteAttach(writeSpec(), base, QUICK_LIMITS)).toBe(1);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      dropped_verdicts: dropped,
      last_error: 'the host refuses to prepare the worker',
    });
  }, TEST_MS);

  it('keeps the exit of the run and the removal request of the same attempt in the record of a failed start', async () => {
    await writeRemoteLink(TEAM, WORKER, base, {
      host: 'build',
      state: 'ended',
      since: new Date().toISOString(),
      launch_attempt_id: ATTEMPT,
      fetched_head: null,
      last_error: 'terminated',
      run_exit: 'terminated',
      removal_requested: true,
    });
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = ATTEMPT;
    process.env.FAKE_ATTACH_PREPARE_ERROR = '1';

    expect(await runRemoteAttach(writeSpec(), base, QUICK_LIMITS)).toBe(1);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      run_exit: 'terminated',
      removal_requested: true,
      last_error: 'the host refuses to prepare the worker',
    });
  }, TEST_MS);

  it('does not carry the exit of the run or the removal request of another attempt into the record of a failed start', async () => {
    await writeRemoteLink(TEAM, WORKER, base, {
      host: 'build',
      state: 'ended',
      since: new Date().toISOString(),
      launch_attempt_id: 'attempt-1',
      fetched_head: null,
      last_error: 'terminated',
      run_exit: 'terminated',
      removal_requested: true,
    });
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = ATTEMPT;
    process.env.FAKE_ATTACH_PREPARE_ERROR = '1';

    expect(await runRemoteAttach(writeSpec(), base, QUICK_LIMITS)).toBe(1);
    const link = await readRemoteLink(TEAM, WORKER, base);
    expect(link).toMatchObject({ state: 'ended', launch_attempt_id: ATTEMPT });
    expect(link).not.toHaveProperty('run_exit');
    expect(link).not.toHaveProperty('removal_requested');
  }, TEST_MS);

  it('shows the reasons of the verdicts that were not stored when the sync fails while the start is asked again', async () => {
    await writeRemoteLink(TEAM, WORKER, base, {
      host: 'build',
      state: 'reconnecting',
      since: new Date().toISOString(),
      launch_attempt_id: ATTEMPT,
      fetched_head: null,
      last_error: null,
      dropped_verdicts: [{ path: 'out/verdict.json', sha256: 'e'.repeat(64), reason: 'the host drained without sending its bytes' }],
    });
    process.env.FAKE_ATTACH_START_LOST_ALWAYS = '1';
    process.env.FAKE_ATTACH_FATAL = join(base, 'fatal');
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const run = runRemoteAttach(writeSpec(), base, QUICK_LIMITS);
    try {
      await untilLogHas('worker_start');
      writeFileSync(join(base, 'fatal'), '');
      expect(await run).toBe(1);
    } finally {
      spy.mockRestore();
      await finishRun(run);
    }
    expect(written.join('')).toContain(
      `[omc] the verdict of ${WORKER} was not stored: out/verdict.json: the host drained without sending its bytes\n`,
    );
  }, TEST_MS);

  it('asks the prepare again when its first reply is lost, and starts once it answers', async () => {
    process.env.FAKE_ATTACH_PREPARE_LOST = join(base, 'prepare-lost');
    process.env.FAKE_ATTACH_DRAIN_ON_SCREEN = '1';

    const code = await runRemoteAttach(writeSpec(), base, QUICK_LIMITS);

    expect(code).toBe(0);
    const lines = logLines();
    expect(lines.filter((line) => line === 'worker_prepare')).toHaveLength(2);
    expect(lines.indexOf('worker_prepare')).toBeLessThan(lines.indexOf('worker_start'));
    expect(lines).toContain('screen');
  }, TEST_MS);

  it('keeps the start of the same attempt in the record of a failed start', async () => {
    await writeLiveLink();
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = ATTEMPT;
    process.env.FAKE_ATTACH_PREPARE_ERROR = '1';

    expect(await runRemoteAttach(writeSpec(), base, QUICK_LIMITS)).toBe(1);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      started: true,
      last_error: 'the host refuses to prepare the worker',
    });
  }, TEST_MS);

  it('does not carry the start of another attempt into the record of a failed start', async () => {
    await writeRemoteLink(TEAM, WORKER, base, {
      host: 'build',
      state: 'connected',
      since: new Date().toISOString(),
      launch_attempt_id: 'attempt-1',
      fetched_head: null,
      last_error: null,
      started: true,
    });
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = ATTEMPT;
    process.env.FAKE_ATTACH_PREPARE_ERROR = '1';

    expect(await runRemoteAttach(writeSpec(), base, QUICK_LIMITS)).toBe(1);
    const link = await readRemoteLink(TEAM, WORKER, base);
    expect(link).toMatchObject({ state: 'ended', launch_attempt_id: ATTEMPT });
    expect(link).not.toHaveProperty('started');
  }, TEST_MS);

  it('ends the link with the reason when only the sync cannot reach the host past the limit', async () => {
    writeFileSync(join(base, 'sync-down'), '');
    process.env.FAKE_ATTACH_SYNC_DOWN = join(base, 'sync-down');
    // The probe and the prepare answer at once; the sync never connects, so the limit runs from the start of the panel.
    const code = await runRemoteAttach(writeSpec(), base, { linkMs: 8_000, startMs: 8_000, retryMs: 20 });

    expect(code).toBe(1);
    expect(logLines()).toContain('worker_prepare');
    expect(logLines()).not.toContain('worker_start');
    expect(logLines()).not.toContain('screen');
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      last_error: expect.stringMatching(/^the host did not get the worker ready in time: .+/),
    });
  }, TEST_MS);

  it('ends the link of a reattach with the reason when the start keeps losing its reply past the limit', async () => {
    process.env.FAKE_ATTACH_START_LOST_ALWAYS = '1';

    const code = await runRemoteAttach(writeSpec({ expect_attempt_id: ATTEMPT }), base, STARTUP_LIMITS);

    expect(code).toBe(1);
    expect(logLines().filter((line) => line === 'worker_start').length).toBeGreaterThan(1);
    expect(logLines()).not.toContain('screen');
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      last_error: expect.stringMatching(/^the host did not answer/),
    });
  }, TEST_MS);

  it('keeps the reason the sync wrote when the sync ends while the start is asked again', async () => {
    process.env.FAKE_ATTACH_START_LOST_ALWAYS = '1';
    process.env.FAKE_ATTACH_FATAL = join(base, 'fatal');

    const run = runRemoteAttach(writeSpec(), base, QUICK_LIMITS);
    try {
      await untilLogHas('worker_start');
      writeFileSync(join(base, 'fatal'), '');
      expect(await run).toBe(1);
    } finally {
      await finishRun(run);
    }
    await untilLinkEnded();
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      last_error: 'the host has no such worker',
    });
  }, TEST_MS);

  it('asks the start again with the same attempt when the first reply is lost, and starts one agent', async () => {
    process.env.FAKE_ATTACH_START_LOST = join(base, 'start-lost');
    process.env.FAKE_ATTACH_DRAIN_ON_SCREEN = '1';

    const code = await runRemoteAttach(writeSpec(), base, QUICK_LIMITS);

    expect(code).toBe(0);
    const lines = logLines();
    expect(lines.filter((line) => line === 'worker_start')).toHaveLength(2);
    expect(lines.filter((line) => line === `attempt ${ATTEMPT}`)).toHaveLength(2);
    expect(lines.filter((line) => line === 'screen')).toHaveLength(1);
  }, TEST_MS);

  it('ends with the exit code of a sync that ended while the start was asked again', async () => {
    process.env.FAKE_ATTACH_START_LOST = join(base, 'start-lost');
    process.env.FAKE_ATTACH_EXIT = '3';

    const run = runRemoteAttach(writeSpec(), base, { ...QUICK_LIMITS, retryMs: 5_000 });
    try {
      await untilLogHas('worker_start');
    } finally {
      await finishRun(run);
    }

    expect(await run).toBe(3);
    expect(logLines().filter((line) => line === 'worker_start')).toHaveLength(1);
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({ state: 'ended', last_error: null });
  }, TEST_MS);

  it('ends with code 1 when the start keeps losing its reply past the limit, and records why the link ended', async () => {
    process.env.FAKE_ATTACH_START_LOST_ALWAYS = '1';

    const code = await runRemoteAttach(writeSpec(), base, STARTUP_LIMITS);

    expect(code).toBe(1);
    const lines = logLines();
    expect(lines.filter((line) => line === 'worker_start').length).toBeGreaterThan(1);
    expect(lines.filter((line) => line === `attempt ${ATTEMPT}`).length).toBeGreaterThan(1);
    expect(lines).not.toContain('screen');
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      launch_attempt_id: ATTEMPT,
      last_error: expect.stringMatching(/^the host did not answer/),
    });
  }, TEST_MS);

  it('ends with the interrupt code when Ctrl+C comes while the screen is not shown', async () => {
    process.env.FAKE_ATTACH_SCREEN_END = join(base, 'screen-end');
    const restoreTerminal = fakeTerminal();
    const listeners = process.stdin.listenerCount('data');
    const run = runRemoteAttach(writeSpec(), base);
    try {
      await untilLogHas('screen');
      writeFileSync(join(base, 'screen-end'), '');
      await until(() => process.stdin.listenerCount('data') > listeners);
      process.stdin.emit('data', Buffer.from([3]));

      expect(await run).toBe(130);
      await untilLogHas('sync_stopped');
    } finally {
      restoreTerminal();
      await finishRun(run);
    }
  }, TEST_MS);

  it('shows the screen again when the link came back before the screen ended', async () => {
    process.env.FAKE_ATTACH_SCREEN_END = join(base, 'screen-end');
    process.env.FAKE_ATTACH_DROP = join(base, 'drop');
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    let ended = false;
    const run = runRemoteAttach(writeSpec(), base).then((code) => {
      ended = true;
      return code;
    });
    try {
      await untilLogHas('screen');
      writeFileSync(join(base, 'drop'), '');
      await until(() => written.some((text) => text.includes('[omc] connection to build lost, retrying')));
      const lost = await untilLinkRecorded('reconnecting');
      // The second connection sends its state while the screen is still up, and the link records it as connected after the loss.
      await until(() => logLines().filter((line) => line === 'state_sent').length === 2);
      await untilLinkRecorded('connected', lost.since);
      writeFileSync(join(base, 'screen-end'), '');
      await until(() => logLines().filter((line) => line === 'screen').length === 2);
      expect(ended).toBe(false);
      // The link was connected when the screen ended, so the screen is shown again without waiting for the link.
      expect(written.some((text) => text.includes('syncing with'))).toBe(false);

      writeFileSync(join(base, 'drain'), '');
      writeFileSync(join(base, 'screen-end'), '');
      expect(await run).toBe(0);
    } finally {
      spy.mockRestore();
      await finishRun(run);
    }
  }, TEST_MS);

  it('closes the screen and ends with the error when the sync fails while the screen is up', async () => {
    process.env.FAKE_ATTACH_SCREEN_END = join(base, 'screen-end');
    process.env.FAKE_ATTACH_FATAL = join(base, 'fatal');

    const run = runRemoteAttach(writeSpec(), base, QUICK_LIMITS);
    try {
      await untilLogHas('screen');
      writeFileSync(join(base, 'fatal'), '');
      expect(await run).toBe(1);
    } finally {
      await finishRun(run);
    }
    await untilLinkEnded();
    expect(await readRemoteLink(TEAM, WORKER, base)).toMatchObject({
      state: 'ended',
      last_error: 'the host has no such worker',
    });
  }, TEST_MS);

  it('ends with code 1 when ssh ignores the stop signal, once the panel has killed it', async () => {
    process.env.FAKE_ATTACH_SCREEN_END = join(base, 'screen-end');
    process.env.FAKE_ATTACH_FATAL = join(base, 'fatal');
    process.env.FAKE_ATTACH_IGNORE_TERM = '1';

    const run = runRemoteAttach(writeSpec(), base, QUICK_LIMITS);
    try {
      await untilLogHas('screen');
      writeFileSync(join(base, 'fatal'), '');
      await untilLogHas('screen_term_ignored');
      expect(await run).toBe(1);
    } finally {
      await finishRun(run);
    }
    await untilLinkEnded();
  }, TEST_MS);

  it('waits for the screen to end, resets the terminal, and only then shows the error and the refused verdicts', async () => {
    process.env.FAKE_ATTACH_SCREEN_END = join(base, 'screen-end');
    process.env.FAKE_ATTACH_FATAL = join(base, 'fatal');
    await writeRemoteLink(TEAM, WORKER, base, {
      host: 'build',
      state: 'reconnecting',
      since: new Date().toISOString(),
      launch_attempt_id: ATTEMPT,
      fetched_head: null,
      last_error: null,
      dropped_verdicts: [{ path: 'out/verdict.json', sha256: 'e'.repeat(64), reason: 'the host drained without sending its bytes' }],
    });
    const restoreTerminal = fakeStdoutTerminal();
    const output: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      output.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    // Whether the panel's ssh had ended at each error the panel printed.
    const sshEndedAtError: boolean[] = [];
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {
      sshEndedAtError.push(logLines().includes('screen_stopped'));
    });
    const run = runRemoteAttach(writeSpec(), base, QUICK_LIMITS);
    try {
      await untilLogHas('screen');
      writeFileSync(join(base, 'fatal'), '');
      expect(await run).toBe(1);
    } finally {
      errors.mockRestore();
      spy.mockRestore();
      restoreTerminal();
      await finishRun(run);
    }

    expect(sshEndedAtError).toEqual([true]);
    const reset = output.findIndex((text) => text.includes('\x1b[?1049l'));
    expect(reset).toBeGreaterThan(-1);
    expect(output.findIndex((text) => text.includes('was not stored'))).toBeGreaterThan(reset);
  }, TEST_MS);

  it('shows a held reason once when the sync reports it again', async () => {
    process.env.FAKE_ATTACH_DRAIN_ON_SCREEN = '1';
    const { syncRemoteWorker: realSync } = await vi.importActual<typeof Bridge>('../remote-bridge.js');
    vi.mocked(syncRemoteWorker).mockImplementationOnce((specPath, options) => {
      options.onHeld?.('the branch is held');
      options.onHeld?.('the branch is held');
      return realSync(specPath, options);
    });
    const output: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      output.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    try {
      expect(await runRemoteAttach(writeSpec(), base, QUICK_LIMITS)).toBe(0);
    } finally {
      spy.mockRestore();
    }

    expect(output.filter((text) => text.includes(' is held: '))).toEqual([
      `[omc] the verdict of ${WORKER} is held: the branch is held\n`,
    ]);
  }, TEST_MS);

  it('shows a lost link at once, and shows the screen again once the link is back', async () => {
    process.env.FAKE_ATTACH_SCREEN_END = join(base, 'screen-end');
    process.env.FAKE_ATTACH_DROP = join(base, 'drop');
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    let ended = false;
    const run = runRemoteAttach(writeSpec(), base).then((code) => {
      ended = true;
      return code;
    });
    try {
      await untilLogHas('screen');
      writeFileSync(join(base, 'drop'), '');
      await until(() => written.some((text) => text.includes('[omc] connection to build lost, retrying')));
      expect(ended).toBe(false);

      // The screen ends while the link is down, and is shown again once the link is back.
      writeFileSync(join(base, 'screen-end'), '');
      await until(() => logLines().filter((line) => line === 'screen').length === 2);
      expect(ended).toBe(false);

      writeFileSync(join(base, 'drain'), '');
      writeFileSync(join(base, 'screen-end'), '');
      expect(await run).toBe(0);
    } finally {
      spy.mockRestore();
      await finishRun(run);
    }
  }, TEST_MS);
});

describe('the notice of a held verdict', () => {
  it('shows each held reason once, and a reason that a retry repeats is not shown again', () => {
    const showHold = firstOccurrence();
    const held = ['the branch is held', 'history was rewritten', 'the branch is held', 'history was rewritten'];

    expect(held.filter((reason) => showHold(reason))).toEqual(['the branch is held', 'history was rewritten']);
  });
});

/** Runs git in `cwd` with a fixed identity, so the test needs no user configuration. */
function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
    stdio: 'ignore',
  });
}

describe.skipIf(SKIP_ON_WINDOWS)('team remote-attach in the worktree of a worker', () => {
  it('reads the team state of the leader when the panel runs in the worker worktree', async () => {
    const worktree = join(base, 'worktree');
    git(base, ['init', '-q']);
    git(base, ['commit', '-q', '--allow-empty', '-m', 'leader']);
    git(base, ['worktree', 'add', '-q', worktree]);
    process.env.OMC_TEAM_LEADER_CWD = base;
    process.env.FAKE_ATTACH_DRAIN_ON_SCREEN = '1';
    const previousCwd = process.cwd();
    const previousExitCode = process.exitCode;
    process.chdir(worktree);
    try {
      await teamCommand(['remote-attach', '--spec', writeSpec()]);
      expect(process.exitCode).toBe(0);
    } finally {
      process.chdir(previousCwd);
      process.exitCode = previousExitCode;
    }
    expect(logLines()).toContain('worker_probe');
    expect(await readRemoteLink(TEAM, WORKER, base)).not.toBeNull();
  }, TEST_MS);
});

describe('the start evidence of a remote worker', () => {
  const FALLBACK = 'worker_startup_evidence_missing';
  const fallback = async (): Promise<string> => FALLBACK;
  const NO_WAIT = { linkMs: 0, startMs: 0 };

  /** Records the link of the worker under the attempt of the test, in `state`, with the given last error and start. */
  async function recordLink(
    state: RemoteLinkRecord['state'],
    options: { lastError?: string; started?: boolean } = {},
  ): Promise<void> {
    await writeRemoteLink(TEAM, WORKER, base, {
      host: 'build',
      state,
      since: new Date().toISOString(),
      launch_attempt_id: ATTEMPT,
      fetched_head: null,
      last_error: options.lastError ?? null,
      ...(options.started === true ? { started: true as const } : {}),
    });
  }

  it('does not name a refused verdict as the start failure when the agent started', async () => {
    await recordLink('ended', { lastError: 'the merge failed', started: true });

    expect(await remoteEvidenceFailureReason(TEAM, WORKER, base, ATTEMPT, fallback)).toBe(FALLBACK);
  });

  it('does not read a reconnect as an ack timeout when the agent started', async () => {
    await recordLink('reconnecting', { started: true });

    expect(await remoteEvidenceFailureReason(TEAM, WORKER, base, ATTEMPT, fallback)).toBe(FALLBACK);
  });

  it('names the reason the link ended with when the agent did not start', async () => {
    await recordLink('ended', { lastError: 'the host did not answer' });

    expect(await remoteEvidenceFailureReason(TEAM, WORKER, base, ATTEMPT, fallback)).toBe(
      'worker_startup_not_ready:the host did not answer',
    );
  });

  it('reads a reconnect as an ack timeout when the agent did not start', async () => {
    await recordLink('reconnecting');

    expect(await remoteEvidenceFailureReason(TEAM, WORKER, base, ATTEMPT, fallback)).toBe('startup_ack_timeout');
  });

  it('does not take the start of an ended link as proof that the agent is live', async () => {
    await recordLink('ended', { lastError: 'the host did not answer', started: true });

    expect(await waitForRemoteStart(TEAM, WORKER, base, ATTEMPT, NO_WAIT)).toEqual({
      outcome: 'ended',
      reason: 'the host did not answer',
    });
  });

  it('takes the start of a connected link as proof that the agent started', async () => {
    await writeLiveLink();

    expect(await waitForRemoteStart(TEAM, WORKER, base, ATTEMPT, NO_WAIT)).toEqual({ outcome: 'started' });
  });
});

/** Waits until `ready` holds. The fake host runs as a real process, so the wait polls with a pause under a generous limit. */
async function until(ready: () => boolean): Promise<void> {
  for (let tries = 0; tries < 500; tries += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the panel did not reach the expected state');
}
