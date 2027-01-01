import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { acquireSlot, REMOTE_SLOT_LIMIT, releaseSlot, setGrantOp } from '../../../scripts/lib/remote-runs.mjs';
import { buildStartupInboxTrigger } from '../runtime-v2.js';
import { readJsonObjectOrNull, writeJsonAtomic } from '../remote-files.js';
import { omcCommandScript, type RemoteExecOptions, runRemoteExec } from '../remote-exec.js';
import { remoteWorkerDir, workerStateRoot } from '../remote-host-store.js';
import { type RemoteWorkerSpec, remoteWorkerId } from '../remote-protocol.js';
import { deliverRemoteStart } from '../remote-startup.js';
import type { StartupScreen } from '../tmux-session.js';

// The startup is the real one. The spy only keeps its result, so a test can wait for the end of the start.
vi.mock('../remote-startup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../remote-startup.js')>();
  return { ...actual, deliverRemoteStart: vi.fn(actual.deliverRemoteStart) };
});

const TEAM = 'team-a';
const WORKER = 'w1';
const GRANT = 'grant-a';
/** Unique per run: a stop signals every process that carries the launch attempt, so two test files must not share one. */
const ATTEMPT = `attempt-${randomUUID()}`;
const ID = remoteWorkerId(TEAM, WORKER, 'instance-1');
const CLI = '/opt/omc/bridge/cli.cjs';
const ENV_KEYS = ['OMC_HOME', 'HOME', 'USERPROFILE', 'CODEX_HOME'] as const;
const FAKE_TIMERS = ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
/**
 * A bound for one wait on a child process. It only ends a wait that never completes; no expectation depends on its length. It is below the
 * 30 s test timeout, so one stuck wait names its stage; two waits in a row can together exceed that timeout.
 */
const WAIT_MS = 20_000;
const CORPUS = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pane-frames');
const savedEnv = new Map<string, string | undefined>();

let root: string;
let home: string;
let worktree: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-exec-')));
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  process.env.OMC_HOME = root;
  const userHome = join(root, 'home');
  mkdirSync(userHome);
  process.env.HOME = userHome;
  process.env.USERPROFILE = userHome;
  delete process.env.CODEX_HOME;
  home = remoteWorkerDir(ID);
  worktree = join(home, 'worktree');
  mkdirSync(worktree, { recursive: true });
  mkdirSync(join(root, 'repo'));
  writeSpec({});
  writeStart(ATTEMPT);
  writeFileSync(join(root, 'remote-ceiling.json'), JSON.stringify({ permission_mode: 'bypassPermissions' }));
  setGrantOp(GRANT, 'worker', true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  rmSync(root, { recursive: true, force: true });
});

function specOf(overrides: Partial<RemoteWorkerSpec>): RemoteWorkerSpec & { digest: string } {
  return {
    grant: GRANT,
    repo: join(root, 'repo'),
    team: TEAM,
    worker: WORKER,
    agent: 'claude',
    model: null,
    effort: null,
    role: null,
    base_commit: 'a'.repeat(40),
    digest: 'digest-1',
    ...overrides,
  };
}

function writeSpec(overrides: Partial<RemoteWorkerSpec>): void {
  writeJsonAtomic(join(home, 'spec.json'), specOf(overrides));
}

function writeStart(attempt: string): void {
  writeJsonAtomic(join(home, 'start.json'), { launch_attempt_id: attempt });
}

/**
 * An agent that ignores the stop signals, as a stuck agent does: only SIGKILL ends it. It writes `ready` once its trap is set, and one
 * line to `received` for each stop signal it gets, so a test can wait for the SIGTERM before it moves the fake clock to the SIGKILL.
 */
function stuckAgent(ready: string, received: string): string {
  return `RECEIVED='${received}'\ntrap 'echo stop >> "$RECEIVED"' TERM HUP\n: > '${ready}'\nwhile :; do sleep 1; done`;
}

/** An agent program: a shell script that ignores the arguments of the launch. */
function agentScript(name: string, body: string): string {
  const path = join(root, 'agents', name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** A screen that answers each read with the next capture (the last one repeats), and records every action taken on it. */
function fakeScreen(captures: string[]): { screen: StartupScreen; actions: string[] } {
  const actions: string[] = [];
  let reads = 0;
  const screen: StartupScreen = {
    provider: 'claude',
    label: 'session=fake',
    read: async () => {
      const captured = captures[Math.min(reads, captures.length - 1)]!;
      reads += 1;
      return { ok: true, captured };
    },
    type: async (text) => {
      actions.push(`type:${text}`);
    },
    key: async (key) => {
      actions.push(`key:${key}`);
    },
  };
  return { screen, actions };
}

/** The options of a run whose agent is `program`. The screen is an idle Claude prompt, unless a test gives its own. */
function optionsFor(program: string, extra: Partial<RemoteExecOptions> = {}): RemoteExecOptions {
  return {
    cli: CLI,
    deps: { resolveBinary: () => program, installPushGuard: () => ({}) },
    screen: fakeScreen(['❯ ']).screen,
    ...extra,
  };
}

function exitRecord(): unknown {
  return readJsonObjectOrNull(join(home, 'exit.json'), 'test');
}

function runRecord(): Record<string, unknown> | null {
  return readJsonObjectOrNull(join(home, 'run.json'), 'test');
}

function slotFiles(): string[] {
  const dir = join(root, 'remote-runs', GRANT);
  return existsSync(dir) ? readdirSync(dir) : [];
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + WAIT_MS;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Sets the contact of the leader at the current time, the way the host reads it: the mtime of the contact file. */
function refreshContact(): void {
  const path = join(home, 'contact');
  writeFileSync(path, '');
  const seconds = Date.now() / 1000;
  utimesSync(path, seconds, seconds);
}

/** Whether a process has ended. A zombie has ended too: it only waits for its parent to collect it. */
function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
  } catch {
    return true;
  }
}

function processGroupOf(pid: number): string {
  return execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim();
}

function parentOf(pid: number): number {
  return Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim());
}

describe('omcCommandScript', () => {
  it('runs the CLI with the node of this process and passes the arguments on, quoting both paths', () => {
    expect(omcCommandScript('/opt/node', "/srv/it's here/cli.cjs")).toBe(
      "#!/bin/sh\nexec '/opt/node' '/srv/it'\\''s here/cli.cjs' \"$@\"\n",
    );
  });
});

describe.skipIf(process.platform === 'win32')('runRemoteExec', () => {
  it('records the run, then the exit of the agent, and frees the slot', async () => {
    await runRemoteExec(home, optionsFor(agentScript('exits', 'exit 3')));

    expect(exitRecord()).toEqual({ code: 3, reason: 'agent_exited' });
    expect(runRecord()).toMatchObject({ pid: process.pid, run: 1, launch_attempt_id: ATTEMPT, fresh: true });
    expect(slotFiles()).toEqual([]);
  });

  it('writes the omc command of the worker with the node and the CLI it was given', async () => {
    await runRemoteExec(home, optionsFor(agentScript('exits', 'exit 0')));

    const command = join(home, 'bin', 'omc');
    expect(readFileSync(command, 'utf8')).toBe(omcCommandScript(process.execPath, CLI));
    expect(statSync(command).mode & 0o777).toBe(0o700);
  });

  it('gives the second start of the worker a run one greater than the first', async () => {
    const program = agentScript('exits', 'exit 0');
    await runRemoteExec(home, optionsFor(program));
    writeStart('attempt-2');
    await runRemoteExec(home, optionsFor(program));

    expect(runRecord()).toMatchObject({ run: 2, launch_attempt_id: 'attempt-2' });
  });

  it('refuses the start with grant_limit when every run slot of the grant is held, and starts nothing', async () => {
    const held: Array<{ path: string; id: string }> = [];
    for (let index = 0; index < REMOTE_SLOT_LIMIT; index += 1) {
      const id = `held-${index}`;
      const path = acquireSlot(GRANT, { pid: process.pid, id, started: new Date().toISOString(), workspace: join(root, 'repo') });
      if (path === undefined) throw new Error('a free slot was expected');
      held.push({ path, id });
    }
    try {
      await runRemoteExec(home, optionsFor(agentScript('exits', 'exit 0')));

      expect(exitRecord()).toEqual({ code: 1, reason: 'grant_limit' });
      expect(runRecord()).toBeNull();
      expect(slotFiles()).toHaveLength(REMOTE_SLOT_LIMIT);
    } finally {
      for (const slot of held) releaseSlot(slot.path, slot.id);
    }
  });

  it('does not start a revoked grant: the worker operations are checked after the slot is taken', async () => {
    setGrantOp(GRANT, 'worker', false);

    await runRemoteExec(home, optionsFor(agentScript('exits', 'exit 0')));

    expect(exitRecord()).toEqual({ code: 1, reason: 'op_not_allowed' });
    expect(runRecord()).toBeNull();
    expect(slotFiles()).toEqual([]);
  });

  it('refuses the start without a bypassPermissions ceiling', async () => {
    writeFileSync(join(root, 'remote-ceiling.json'), JSON.stringify({ permission_mode: 'default' }));

    await runRemoteExec(home, optionsFor(agentScript('exits', 'exit 0')));

    expect(exitRecord()).toEqual({ code: 1, reason: 'worker_needs_bypass_ceiling' });
    expect(runRecord()).toBeNull();
  });

  it('writes the reason in the exit record when the program is not installed', async () => {
    await runRemoteExec(home, {
      cli: CLI,
      deps: {
        resolveBinary: () => {
          throw new Error('program not installed');
        },
        installPushGuard: () => ({}),
      },
    });

    expect(exitRecord()).toEqual({ code: 1, reason: 'agent_unavailable' });
    expect(runRecord()).toBeNull();
    expect(slotFiles()).toEqual([]);
  });

  it('writes the reason in the exit record when the program cannot be run', async () => {
    await runRemoteExec(home, optionsFor(join(root, 'agents', 'missing-program')));

    expect(exitRecord()).toEqual({ code: 1, reason: 'agent_unavailable' });
    expect(runRecord()).toBeNull();
    expect(slotFiles()).toEqual([]);
  });

  it('ends the start with a reason when the agent has no prompt mode and the worker has an initial prompt', async () => {
    writeSpec({ agent: 'codex', initial_prompt: 'Start the task.' });

    await runRemoteExec(home, optionsFor(agentScript('exits', 'exit 0')));

    expect(exitRecord()).toEqual({ code: 1, reason: 'initial_prompt_unsupported' });
    expect(runRecord()).toBeNull();
    expect(slotFiles()).toEqual([]);
  });

  it('stops the agent on SIGTERM, records the exit, and frees the slot', async () => {
    const running = runRemoteExec(home, optionsFor(agentScript('sleeps', 'exec sleep 1000')));
    await waitFor(() => runRecord() !== null, 'the run record');

    process.emit('SIGTERM', 'SIGTERM');
    await running;

    expect(exitRecord()).toEqual({ code: null, reason: 'terminated' });
    expect(slotFiles()).toEqual([]);
  });

  it('holds a slot that names the worker while the agent runs', async () => {
    const running = runRemoteExec(home, optionsFor(agentScript('sleeps', 'exec sleep 1000')));
    await waitFor(() => runRecord() !== null, 'the run record');

    const records = slotFiles().map((name) => readJsonObjectOrNull(join(root, 'remote-runs', GRANT, name), 'test'));
    expect(records).toEqual([expect.objectContaining({ id: ID })]);

    process.emit('SIGTERM', 'SIGTERM');
    await running;
  });

  it('gives the agent the OMC_HOME its caller had, or none', async () => {
    const seen = join(root, 'seen-omc-home');
    const program = agentScript('reports-home', `printf '%s' "\${OMC_HOME-unset}" > '${seen}'`);
    const callerHome = join(root, 'caller-omc-home');
    process.env.OMC_HOME = callerHome;
    await runRemoteExec(home, optionsFor(program));
    expect(readFileSync(seen, 'utf8')).toBe(callerHome);

    delete process.env.OMC_HOME;
    await runRemoteExec(home, optionsFor(program));
    expect(readFileSync(seen, 'utf8')).toBe('unset');
  });

  it('kills an agent that ignores SIGTERM and SIGHUP when its grant is revoked', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const ready = join(root, 'stuck.ready');
    const received = join(root, 'stuck.received');
    const running = runRemoteExec(home, optionsFor(agentScript('stuck', stuckAgent(ready, received))));
    await waitFor(() => existsSync(ready), 'the agent to set its traps');

    process.emit('SIGTERM', 'SIGTERM');
    // The SIGTERM follows the listing of the descendants, which runs on real timers: the SIGKILL timer is moved only after it arrived.
    await waitFor(() => existsSync(received), 'the agent to receive SIGTERM');
    vi.advanceTimersByTime(10_000);
    await running;

    expect(readFileSync(received, 'utf8')).toBe('stop\n');
    expect(exitRecord()).toEqual({ code: null, reason: 'terminated' });
    expect(slotFiles()).toEqual([]);
  });

  it('kills an agent that ignores SIGTERM and SIGHUP when the leader has gone', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const ready = join(root, 'stuck.ready');
    const received = join(root, 'stuck.received');
    const program = agentScript('stuck', stuckAgent(ready, received));
    const running = runRemoteExec(home, optionsFor(program, { contactLimitMs: 2_000, checkMs: 100 }));
    // The spawn handler sets the contact check and then writes run.json. The agent can set its traps before that handler runs,
    // and a clock moved that early would never reach the check.
    await waitFor(() => runRecord() !== null, 'the run record');
    await waitFor(() => existsSync(ready), 'the agent to set its traps');

    // The leader is gone after 2 s of fake time. The stop sends SIGTERM once the listing has run; the SIGKILL timer is moved after that.
    vi.advanceTimersByTime(2_500);
    await waitFor(() => existsSync(received), 'the agent to receive SIGTERM');
    vi.advanceTimersByTime(10_000);
    await running;

    expect(exitRecord()).toEqual({ code: null, reason: 'leader_gone' });
    expect(existsSync(worktree)).toBe(true);
    expect(slotFiles()).toEqual([]);
  });

  it.skipIf(process.platform !== 'linux')('stops a descendant of the agent that runs in a process group of its own', async () => {
    const pidFile = join(root, 'descendant.pid');
    // The descendant starts a new session. The agent ends on SIGTERM and leaves the descendant behind, as a shell background job does.
    const program = agentScript('spawns', `setsid sleep 1000 &\necho $! > '${pidFile}'\nwait`);
    const running = runRemoteExec(home, optionsFor(program));
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 'the descendant');
    const descendant = Number(readFileSync(pidFile, 'utf8').trim());
    try {
      await waitFor(() => processGroupOf(descendant) !== processGroupOf(process.pid), 'the descendant to start a group of its own');

      process.emit('SIGTERM', 'SIGTERM');
      await running;

      expect(processGone(descendant)).toBe(true);
      expect(exitRecord()).toEqual({ code: null, reason: 'terminated' });
    } finally {
      if (!processGone(descendant)) process.kill(descendant, 'SIGKILL');
    }
  });

  it.skipIf(process.platform !== 'linux')('stops a process of the agent whose parent ended before the stop', async () => {
    const orphanFile = join(root, 'orphan.pid');
    const agentFile = join(root, 'agent.pid');
    // The background job is a child of a subshell that ends before the agent continues, so the job is re-parented; the agent then
    // writes its pid and becomes the sleep. Only the launch attempt in its environment ties the job to this agent.
    const program = agentScript('orphans', `( sleep 1000 & echo $! > '${orphanFile}' )\necho $$ > '${agentFile}'\nexec sleep 1000`);
    const running = runRemoteExec(home, optionsFor(program));
    await waitFor(() => existsSync(agentFile) && readFileSync(agentFile, 'utf8').trim() !== '', 'the agent');
    const agent = Number(readFileSync(agentFile, 'utf8').trim());
    const orphan = Number(readFileSync(orphanFile, 'utf8').trim());
    try {
      expect(parentOf(orphan)).not.toBe(agent);

      process.emit('SIGTERM', 'SIGTERM');
      await running;

      expect(processGone(orphan)).toBe(true);
      expect(exitRecord()).toEqual({ code: null, reason: 'terminated' });
    } finally {
      if (!processGone(orphan)) process.kill(orphan, 'SIGKILL');
    }
  });

  it('keeps the agent alive while the leader refreshes the contact every 500 ms under a 2 s limit', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const running = runRemoteExec(home, optionsFor(agentScript('sleeps', 'exec sleep 1000'), { contactLimitMs: 2_000, checkMs: 100 }));
    await waitFor(() => runRecord() !== null, 'the run record');

    for (let step = 0; step < 10; step += 1) {
      refreshContact();
      vi.advanceTimersByTime(500);
    }
    // Had the contact expired, the stop would have been recorded as leader_gone and the SIGTERM below would not change it.
    process.emit('SIGTERM', 'SIGTERM');
    await running;

    expect(exitRecord()).toEqual({ code: null, reason: 'terminated' });
  });

  it('stops the agent with leader_gone when the leader has not contacted the host for the limit, and keeps the copy', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const running = runRemoteExec(home, optionsFor(agentScript('sleeps', 'exec sleep 1000'), { contactLimitMs: 2_000, checkMs: 100 }));
    await waitFor(() => runRecord() !== null, 'the run record');

    vi.advanceTimersByTime(2_500);
    await running;

    expect(exitRecord()).toEqual({ code: null, reason: 'leader_gone' });
    expect(existsSync(worktree)).toBe(true);
    expect(slotFiles()).toEqual([]);
  });

  it('records the Codex rollout of the run as the worker conversation', async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const codexHome = join(root, 'codex');
    process.env.CODEX_HOME = codexHome;
    writeSpec({ agent: 'codex' });
    const sessionId = 'codex-session-1';
    const rollout = join(codexHome, 'sessions', '2027', '01', '01', `rollout-2027-01-01T00-00-00-${sessionId}.jsonl`);
    mkdirSync(dirname(rollout), { recursive: true });
    writeFileSync(rollout, `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: worktree, timestamp: new Date(Date.now()).toISOString() } })}\n`);

    const running = runRemoteExec(home, optionsFor(agentScript('sleeps', 'exec sleep 1000')));
    await waitFor(() => runRecord() !== null, 'the run record');
    // The search runs asynchronously: the record is written after the poll fires, so it is awaited.
    vi.advanceTimersByTime(30_000);
    const recordPath = join(workerStateRoot(ID, TEAM), 'workers', WORKER, 'provider-session.json');
    await waitFor(() => existsSync(recordPath), 'the conversation record');

    const record = readJsonObjectOrNull(recordPath, 'test');
    expect(record).toMatchObject({
      schema_version: 1,
      provider: 'codex',
      session_id: sessionId,
      transcript_path: rollout,
      cwd: worktree,
      launch_attempt_id: ATTEMPT,
      host_pid: null,
      source: 'rollout',
    });
    process.emit('SIGTERM', 'SIGTERM');
    await running;
  });
});

describe.skipIf(process.platform === 'win32')('runRemoteExec startup command', () => {
  it('types the leader command once into the ready agent, and marks the run started', async () => {
    const fake = fakeScreen(['❯ ']);
    const running = runRemoteExec(home, optionsFor(agentScript('sleeps', 'exec sleep 1000'), { screen: fake.screen }));
    await waitFor(() => runRecord()?.started === true, 'the started mark');

    expect(fake.actions.filter((action) => action.startsWith('type:'))).toEqual([
      `type:${buildStartupInboxTrigger(home, TEAM, WORKER, ATTEMPT)}`,
    ]);
    process.emit('SIGTERM', 'SIGTERM');
    await running;
    expect(exitRecord()).toEqual({ code: null, reason: 'terminated' });
  });

  it('stops the agent with the name of the dialog that needs the user, and types nothing', async () => {
    const fake = fakeScreen([readFileSync(join(CORPUS, 'claude/2.1.325/trust.txt'), 'utf8')]);
    await runRemoteExec(home, optionsFor(agentScript('sleeps', 'exec sleep 1000'), { screen: fake.screen }));

    expect(exitRecord()).toEqual({ code: null, reason: 'claude_directory_consent_required' });
    expect(fake.actions).toEqual([]);
    expect(runRecord()).not.toHaveProperty('started');
    expect(slotFiles()).toEqual([]);
  });

  it('starts a prompt-mode agent without a command, and records it started at once', async () => {
    writeSpec({ agent: 'gemini' });
    const fake = fakeScreen(['❯ ']);
    const running = runRemoteExec(home, optionsFor(agentScript('sleeps', 'exec sleep 1000'), { screen: fake.screen }));
    await waitFor(() => runRecord() !== null, 'the run record');

    expect(runRecord()).toMatchObject({ started: true });
    expect(fake.actions).toEqual([]);
    process.emit('SIGTERM', 'SIGTERM');
    await running;
  });

  it('types one command for each start of the worker, and the command carries the attempt it starts', async () => {
    const first = fakeScreen(['❯ ']);
    const running = runRemoteExec(home, optionsFor(agentScript('sleeps', 'exec sleep 1000'), { screen: first.screen }));
    await waitFor(() => runRecord()?.started === true, 'the first start');
    process.emit('SIGTERM', 'SIGTERM');
    await running;

    writeStart('attempt-2');
    const second = fakeScreen(['❯ ']);
    const restarted = runRemoteExec(home, optionsFor(agentScript('sleeps', 'exec sleep 1000'), { screen: second.screen }));
    await waitFor(() => runRecord()?.started === true && runRecord()?.launch_attempt_id === 'attempt-2', 'the second start');
    process.emit('SIGTERM', 'SIGTERM');
    await restarted;

    const typed = (actions: string[]): string[] => actions.filter((action) => action.startsWith('type:'));
    expect(typed(first.actions)).toEqual([`type:${buildStartupInboxTrigger(home, TEAM, WORKER, ATTEMPT)}`]);
    expect(typed(second.actions)).toEqual([`type:${buildStartupInboxTrigger(home, TEAM, WORKER, 'attempt-2')}`]);
  });

  it('stops with terminated, and types nothing, when it is stopped before the agent is ready', async () => {
    let ended = false;
    const actions: string[] = [];
    const screen: StartupScreen = {
      provider: 'claude',
      label: 'session=fake',
      read: async () => (ended ? { ok: false, reason: 'provider_exited' } : { ok: true, captured: '' }),
      type: async (text) => {
        actions.push(`type:${text}`);
      },
      key: async (key) => {
        actions.push(`key:${key}`);
      },
    };
    const running = runRemoteExec(home, optionsFor(agentScript('sleeps', 'exec sleep 1000'), { screen }));
    await waitFor(() => runRecord() !== null, 'the run record');

    ended = true;
    process.emit('SIGTERM', 'SIGTERM');
    await running;

    expect(exitRecord()).toEqual({ code: null, reason: 'terminated' });
    expect(actions).toEqual([]);
  });

  it('types nothing into the real pane once the agent has ended, without a substituted screen', async () => {
    // A fake tmux on PATH logs every call and answers like a ready Claude pane. Its first read waits for RELEASE, and the agent
    // ends only after that read has started, so the ending is known before the command could be typed.
    const binDir = join(root, 'bin');
    const log = join(root, 'tmux.log');
    const go = join(root, 'go');
    const release = join(root, 'release');
    mkdirSync(binDir);
    writeFileSync(
      join(binDir, 'tmux'),
      [
        '#!/bin/sh',
        `echo "$*" >> '${log}'`,
        'case "$*" in',
        `  *display-message*) touch '${go}'; while [ ! -e '${release}' ]; do sleep 0.05; done; echo 0 ;;`,
        "  *capture-pane*) printf '%s\\n' '❯ ' ;;",
        'esac',
        '',
      ].join('\n'),
    );
    chmodSync(join(binDir, 'tmux'), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${binDir}${delimiter}${savedPath ?? ''}`;
    try {
      const agent = agentScript('waits', `while [ ! -e '${go}' ]; do sleep 0.05; done\nexit 0`);
      vi.mocked(deliverRemoteStart).mockClear();
      const running = runRemoteExec(home, {
        cli: CLI,
        deps: { resolveBinary: () => agent, installPushGuard: () => ({}) },
      });
      await waitFor(() => existsSync(go), 'the first read of the pane');
      await running;
      expect(exitRecord()).toEqual({ code: 0, reason: 'agent_exited' });

      // The pane is read once more after the release. The start ends with the reason of that read, which finds the agent gone. Its
      // result is awaited, so every tmux call the start makes has happened before the log is read.
      writeFileSync(release, '');
      const [delivery] = vi.mocked(deliverRemoteStart).mock.results;
      if (delivery?.type !== 'return') throw new Error('the startup command was not delivered');
      await expect(delivery.value).resolves.toEqual({ ok: false, reason: 'provider_exited' });

      const calls = readFileSync(log, 'utf8');
      expect(calls).toContain('capture-pane');
      expect(calls).not.toContain('send-keys');
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
    }
  });
});
