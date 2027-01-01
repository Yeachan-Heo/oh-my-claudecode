import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { dirname, join } from 'path';
import { acquireSlot, REMOTE_SLOT_LIMIT, releaseSlot, setGrantOp } from '../../../scripts/lib/remote-runs.mjs';
import { readJsonObjectOrNull, writeJsonAtomic } from '../remote-files.js';
import { omcCommandScript, type RemoteExecOptions, runRemoteExec } from '../remote-exec.js';
import { remoteWorkerDir, workerStateRoot } from '../remote-host-store.js';
import { type RemoteWorkerSpec, remoteWorkerId } from '../remote-protocol.js';

const TEAM = 'team-a';
const WORKER = 'w1';
const GRANT = 'grant-a';
const ATTEMPT = 'attempt-1';
const ID = remoteWorkerId(TEAM, WORKER, 'instance-1');
const CLI = '/opt/omc/bridge/cli.cjs';
const ENV_KEYS = ['OMC_HOME', 'HOME', 'USERPROFILE', 'CODEX_HOME'] as const;
const FAKE_TIMERS = ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
/** A bound for waiting on a child process. It only ends a wait that never completes; no expectation depends on its length. */
const WAIT_MS = 30_000;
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

/** An agent program: a shell script that ignores the arguments of the launch. */
function agentScript(name: string, body: string): string {
  const path = join(root, 'agents', name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function optionsFor(program: string, extra: Partial<RemoteExecOptions> = {}): RemoteExecOptions {
  return {
    cli: CLI,
    deps: { resolveBinary: () => program, installPushGuard: () => ({}) },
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
    vi.advanceTimersByTime(30_000);

    const record = readJsonObjectOrNull(join(workerStateRoot(ID, TEAM), 'workers', WORKER, 'provider-session.json'), 'test');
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
