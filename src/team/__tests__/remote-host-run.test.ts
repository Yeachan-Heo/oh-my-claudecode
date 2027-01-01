import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { markWorktreeReady, recordDelivered, remoteWorkerDir, workerStateRoot } from '../remote-host-store.js';
import { remoteWorkerId, type RemoteStart, type RemoteWorkerSpec, type RemoteWorkerState } from '../remote-protocol.js';
import { stopWorkerProcess, workerDrained, workerStart, workerState, type WorkerStartInput } from '../remote-host-run.js';
import { fileVersion } from '../remote-files.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

// The real fileVersion stays in place; the spy only records which files the drained check hashes.
vi.mock('../remote-files.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../remote-files.js')>();
  return { ...actual, fileVersion: vi.fn(actual.fileVersion) };
});

const GRANT = 'grant-a';
const OTHER_GRANT = 'grant-b';
const TEAM = 'team-a';
const WORKER = 'worker-1';
const SLEEPING_AGENT = { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] };
const EXITING_AGENT = { command: process.execPath, args: ['-e', 'process.exit(0)'] };
/** An agent that ignores SIGTERM and SIGHUP, and writes a file once both handlers are installed. */
const TERM_IGNORING_AGENT = {
  command: process.execPath,
  args: [
    '-e',
    "process.on('SIGTERM', () => {}); process.on('SIGHUP', () => {}); require('fs').writeFileSync('../ignores-stop', ''); setInterval(() => {}, 1000)",
  ],
};
/** An agent that records its exit the way remote-exec does, then ends. */
const RECORDING_EXIT_AGENT = {
  command: process.execPath,
  args: ['-e', "require('fs').writeFileSync('../exit.json', JSON.stringify({ code: 3, reason: 'done' })); process.exit(3);"],
};
const hasTmux = process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0;
const READY_MARKER = 'worktree.ready';

let root: string;
let tmuxDir: string;
let savedOmcHome: string | undefined;
let savedTmuxTmpdir: string | undefined;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;
let started: string[];

function sha(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function writeConfig(ops: string[], ceiling = 'bypassPermissions'): void {
  writeFileSync(join(root, 'remote-grants.json'), JSON.stringify({ [GRANT]: { ops }, [OTHER_GRANT]: { ops } }));
  writeFileSync(join(root, 'remote-ceiling.json'), JSON.stringify({ permission_mode: ceiling }));
}

function spec(): RemoteWorkerSpec {
  return { grant: GRANT, repo: join(root, 'repo'), team: TEAM, worker: WORKER, agent: 'claude', model: null, effort: null, role: null, base_commit: 'base' };
}

/** The id of the worker and its directory with a worktree and a stored spec, as worker_prepare leaves them. */
function prepare(): { id: string; dir: string; stateRoot: string } {
  const id = remoteWorkerId(TEAM, WORKER, 'instance-1');
  const dir = remoteWorkerDir(id);
  mkdirSync(join(dir, 'worktree'), { recursive: true });
  markWorktreeReady(id);
  writeFileSync(join(dir, 'spec.json'), JSON.stringify({ ...spec(), digest: 'digest-1' }));
  started.push(id);
  return { id, dir, stateRoot: workerStateRoot(id, TEAM) };
}

function startInput(id: string, extra: Partial<WorkerStartInput> = {}): WorkerStartInput {
  return { grant: GRANT, worker_id: id, launch_attempt_id: 'attempt-1', agent: SLEEPING_AGENT, ...extra };
}

function tmux(args: string[]): string {
  return execFileSync('tmux', ['-L', 'omc-remote', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function sessionExists(id: string): boolean {
  try {
    tmux(['has-session', '-t', `=${id}`]);
    return true;
  } catch {
    return false;
  }
}

/** The pid of the agent in the worker's session, or null while there is no session. */
function panePid(id: string): number | null {
  try {
    const pid = Number(tmux(['list-panes', '-s', '-t', `=${id}`, '-F', '#{pane_pid}']).split('\n')[0]);
    return Number.isSafeInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Plays remote-exec for a fake agent: once the agent's pane exists, it records the run with the launch attempt in start.json,
 * the way remote-exec does. The identity is read from the agent's pid, as the host reads it back.
 */
async function recordRun(id: string, dir: string, run = 1): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const pid = panePid(id);
    const identity = pid === null ? null : currentStrictProcessStartIdentity(pid);
    if (pid !== null && identity !== null) {
      const start = JSON.parse(readFileSync(join(dir, 'start.json'), 'utf8')) as RemoteStart;
      writeFileSync(join(dir, 'run.json'), JSON.stringify({
        pid,
        start_identity: identity,
        run,
        launch_attempt_id: start.launch_attempt_id,
        started_at: new Date().toISOString(),
      }));
      return;
    }
    if (Date.now() >= deadline) throw new Error('the agent pane did not appear');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Starts the worker with a fake agent that records its own run. */
async function startRecorded(input: WorkerStartInput): Promise<RemoteWorkerState> {
  const [, state] = await Promise.all([recordRun(input.worker_id, remoteWorkerDir(input.worker_id)), workerStart(input)]);
  return state;
}

function initRepo(worktree: string): string {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'omc-test',
    GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
    GIT_COMMITTER_NAME: 'omc-test',
    GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
  };
  execFileSync('git', ['init', '-q'], { cwd: worktree, env });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'base'], { cwd: worktree, env });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8', env }).trim();
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-host-run-')));
  tmuxDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-tmux-')));
  savedOmcHome = process.env.OMC_HOME;
  savedTmuxTmpdir = process.env.TMUX_TMPDIR;
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  process.env.OMC_HOME = root;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.TMUX_TMPDIR = tmuxDir;
  started = [];
  writeConfig(['task', 'worker']);
  mkdirSync(join(root, 'repo'));
  writeFileSync(join(root, 'remote-workspaces.json'), JSON.stringify([join(root, 'repo')]));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const id of started) await stopWorkerProcess(id, 1_000);
  try {
    tmux(['kill-server']);
  } catch {
    // No tmux server of this test is running.
  }
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  if (savedTmuxTmpdir === undefined) delete process.env.TMUX_TMPDIR;
  else process.env.TMUX_TMPDIR = savedTmuxTmpdir;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedUserProfile;
  rmSync(root, { recursive: true, force: true });
  rmSync(tmuxDir, { recursive: true, force: true });
});

describe('worker_state', () => {
  it('reports a worker without a stored spec as missing and drained', () => {
    const id = remoteWorkerId(TEAM, WORKER, 'instance-unknown');
    expect(workerState(id, GRANT)).toEqual({ event: 'state', alive: false, drained: true, missing: true });
  });

  it('reports a worker of another grant as missing', () => {
    const { id } = prepare();
    expect(workerState(id, OTHER_GRANT)).toEqual({ event: 'state', alive: false, drained: true, missing: true });
  });

  it('reports the head, and a dirty state that ignores the hook bookkeeping and the state files', () => {
    const { id, dir } = prepare();
    const worktree = join(dir, 'worktree');
    const head = initRepo(worktree);

    expect(workerState(id, GRANT)).toMatchObject({ head, dirty: false });

    mkdirSync(join(worktree, '.omc', 'state'), { recursive: true });
    writeFileSync(join(worktree, '.omc', 'state', 'x.json'), '{}\n');
    mkdirSync(join(worktree, '.claude'));
    writeFileSync(join(worktree, '.claude', 'settings.local.json'), '{}\n');
    expect(workerState(id, GRANT)).toMatchObject({ head, dirty: false });

    writeFileSync(join(worktree, 'note.txt'), 'changed\n');
    expect(workerState(id, GRANT)).toMatchObject({ head, dirty: true });
  });
});

describe('drained', () => {
  it('is false while the agent is alive', () => {
    const { id } = prepare();
    expect(workerDrained(id, spec(), true)).toBe(false);
    expect(workerDrained(id, spec(), false)).toBe(true);
  });

  it('is false while an outbox entry has no reply', () => {
    const { id, dir } = prepare();
    mkdirSync(join(dir, 'outbox'));
    mkdirSync(join(dir, 'replies'));
    writeFileSync(join(dir, 'outbox', '000000000001-req-1.json'), '{}');
    expect(workerDrained(id, spec(), false)).toBe(false);

    writeFileSync(join(dir, 'replies', 'req-1.json'), '{}');
    expect(workerDrained(id, spec(), false)).toBe(true);
  });

  it('is false for a status file of the worker that delivered.json does not record at its current version', () => {
    const { id, stateRoot } = prepare();
    const rel = `workers/${WORKER}/status.json`;
    mkdirSync(join(stateRoot, 'workers', WORKER), { recursive: true });
    writeFileSync(join(stateRoot, rel), '{"state":"idle"}\n');
    expect(workerDrained(id, spec(), false)).toBe(false);

    recordDelivered(id, { [rel]: { sha256: sha('{"state":"busy"}\n') } });
    expect(workerDrained(id, spec(), false)).toBe(false);

    recordDelivered(id, { [rel]: { sha256: sha('{"state":"idle"}\n') } });
    expect(workerDrained(id, spec(), false)).toBe(true);
  });

  it('hashes a file again only after its size, mtime or ctime changed', () => {
    const { id, stateRoot } = prepare();
    const rel = `workers/${WORKER}/status.json`;
    const path = join(stateRoot, rel);
    mkdirSync(join(stateRoot, 'workers', WORKER), { recursive: true });
    writeFileSync(path, '{"state":"idle"}\n');
    recordDelivered(id, { [rel]: { sha256: sha('{"state":"idle"}\n') } });
    expect(workerDrained(id, spec(), false)).toBe(true);

    const hashed = vi.mocked(fileVersion);
    hashed.mockClear();
    expect(workerDrained(id, spec(), false)).toBe(true);
    expect(hashed.mock.calls.map(([hashedPath]) => hashedPath)).not.toContain(path);

    // The new content is longer, so its size differs whatever the clock resolution. Until delivered.json records it, the file is not settled.
    writeFileSync(path, '{"state":"busy","since":"now"}\n');
    expect(workerDrained(id, spec(), false)).toBe(false);
    expect(hashed.mock.calls.filter(([hashedPath]) => hashedPath === path)).toHaveLength(1);

    recordDelivered(id, { [rel]: { sha256: sha('{"state":"busy","since":"now"}\n') } });
    expect(workerDrained(id, spec(), false)).toBe(true);
  });

  it('is false for a file whose content changed at the same size', () => {
    const { id, stateRoot } = prepare();
    const rel = `workers/${WORKER}/status.json`;
    const path = join(stateRoot, rel);
    mkdirSync(join(stateRoot, 'workers', WORKER), { recursive: true });
    writeFileSync(path, '{"state":"idle"}\n');
    recordDelivered(id, { [rel]: { sha256: sha('{"state":"idle"}\n') } });
    expect(workerDrained(id, spec(), false)).toBe(true);

    // Same size as the recorded content. The later mtime makes the change visible whatever the clock resolution.
    writeFileSync(path, '{"state":"busy"}\n');
    const later = new Date(Date.now() + 10_000);
    utimesSync(path, later, later);
    expect(workerDrained(id, spec(), false)).toBe(false);
  });

  it('is false for a file in files/out that is not recorded in delivered.json', () => {
    const { id, stateRoot } = prepare();
    const rel = `workers/${WORKER}/files/out/report.txt`;
    mkdirSync(join(stateRoot, 'workers', WORKER, 'files', 'out'), { recursive: true });
    writeFileSync(join(stateRoot, rel), 'done\n');
    expect(workerDrained(id, spec(), false)).toBe(false);

    recordDelivered(id, { [rel]: { sha256: sha('done\n') } });
    expect(workerDrained(id, spec(), false)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('stops at an undelivered file before a FIFO in files/out', () => {
    const { id, stateRoot } = prepare();
    const out = join(stateRoot, 'workers', WORKER, 'files', 'out');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'a.txt'), 'undelivered\n');
    execFileSync('mkfifo', [join(out, 'b')]);
    expect(workerDrained(id, spec(), false)).toBe(false);
  });

  it('counts a rejected file as settled once its current version is recorded', () => {
    const { id, stateRoot } = prepare();
    const rel = `workers/${WORKER}/files/out/big.bin`;
    mkdirSync(join(stateRoot, 'workers', WORKER, 'files', 'out'), { recursive: true });
    writeFileSync(join(stateRoot, rel), 'big\n');
    recordDelivered(id, { [rel]: { sha256: sha('big\n'), rejected: 'file_too_large' } });
    expect(workerDrained(id, spec(), false)).toBe(true);
  });

  it('does not count the leader files of the team state, nor files of other workers', () => {
    const { id, stateRoot } = prepare();
    mkdirSync(join(stateRoot, 'tasks'), { recursive: true });
    mkdirSync(join(stateRoot, 'workers', 'worker-2'), { recursive: true });
    writeFileSync(join(stateRoot, 'config.json'), '{}\n');
    writeFileSync(join(stateRoot, 'tasks', 'task-1.json'), '{}\n');
    writeFileSync(join(stateRoot, 'workers', 'worker-2', 'status.json'), '{}\n');
    expect(workerDrained(id, spec(), false)).toBe(true);
  });

  it('keeps a removed provider failure blocking until its removal is recorded', () => {
    const { id } = prepare();
    const rel = `workers/${WORKER}/provider-failure.json`;
    recordDelivered(id, { [rel]: { sha256: sha('{"reason":"quota"}\n') } });
    expect(workerDrained(id, spec(), false)).toBe(false);

    recordDelivered(id, { [rel]: { sha256: null } });
    expect(workerDrained(id, spec(), false)).toBe(true);
  });

  it('does not block on a removed delivered file other than a provider failure', () => {
    const { id } = prepare();
    recordDelivered(id, { [`workers/${WORKER}/status.json`]: { sha256: sha('{}\n') } });
    expect(workerDrained(id, spec(), false)).toBe(true);
  });
});

describe('worker_start refusals', () => {
  it('refuses a grant without the worker operation', async () => {
    writeConfig(['task']);
    const { id } = prepare();
    await expect(workerStart(startInput(id))).rejects.toHaveProperty('code', 'op_not_allowed');
  });

  it('refuses a host whose ceiling is below bypassPermissions', async () => {
    writeConfig(['task', 'worker'], 'default');
    const { id } = prepare();
    await expect(workerStart(startInput(id))).rejects.toHaveProperty('code', 'worker_needs_bypass_ceiling');
  });

  it('refuses a worker of another grant as not found', async () => {
    const { id } = prepare();
    await expect(workerStart(startInput(id, { grant: OTHER_GRANT }))).rejects.toHaveProperty('code', 'worker_not_found');
  });

  it('refuses an attempt id outside the allowed characters', async () => {
    const { id } = prepare();
    await expect(workerStart(startInput(id, { launch_attempt_id: 'bad id' }))).rejects.toHaveProperty('code', 'bad_request');
  });

  it('refuses a worker that has no worktree', async () => {
    const { id, dir } = prepare();
    rmSync(join(dir, 'worktree'), { recursive: true, force: true });
    await expect(workerStart(startInput(id))).rejects.toHaveProperty('code', 'worker_not_prepared');
  });

  it('refuses a worktree that is not marked ready', async () => {
    const { id, dir } = prepare();
    rmSync(join(dir, READY_MARKER), { force: true });
    await expect(workerStart(startInput(id))).rejects.toHaveProperty('code', 'worker_not_prepared');
    expect(existsSync(join(dir, 'start.json'))).toBe(false);
    expect(sessionExists(id)).toBe(false);
  });

  it('refuses a worker whose repository was removed from the trusted list', async () => {
    const { id, dir } = prepare();
    writeFileSync(join(root, 'remote-workspaces.json'), JSON.stringify([]));
    await expect(workerStart(startInput(id))).rejects.toHaveProperty('code', 'workspace_not_trusted');
    expect(existsSync(join(dir, 'start.json'))).toBe(false);
    expect(sessionExists(id)).toBe(false);
  });
});

describe.skipIf(!hasTmux)('worker_start in tmux', () => {
  it('starts the agent in its session and returns the run it recorded', async () => {
    const { id, dir } = prepare();
    const state = await startRecorded(startInput(id, { resume_session_id: 'session-1' }));

    expect(state).toMatchObject({ event: 'state', alive: true, drained: false, run: 1, launch_attempt_id: 'attempt-1' });
    expect(sessionExists(id)).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'start.json'), 'utf8'))).toEqual({ launch_attempt_id: 'attempt-1', resume_session_id: 'session-1' });
    expect(workerState(id, GRANT)).toMatchObject({ alive: true });
  });

  it('gives two parallel starts one agent: one start runs, the other reports the running agent as reused', async () => {
    const { id, dir } = prepare();
    const [, first, second] = await Promise.all([
      recordRun(id, dir),
      workerStart(startInput(id, { launch_attempt_id: 'attempt-a' })),
      workerStart(startInput(id, { launch_attempt_id: 'attempt-b' })),
    ]);

    expect([first, second].filter((state) => state.reused === true)).toHaveLength(1);
    expect(panePid(id)).toBe(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')).pid);
  });

  it('starts no agent again for an attempt that has started here, once its agent has ended', async () => {
    const { id } = prepare();
    await startRecorded(startInput(id));
    await stopWorkerProcess(id, 2_000);

    const state = await workerStart(startInput(id));

    expect(state).toMatchObject({ event: 'state', alive: false, run: 1, launch_attempt_id: 'attempt-1' });
    expect(sessionExists(id)).toBe(false);

    // A new attempt still starts an agent.
    const next = await startRecorded(startInput(id, { launch_attempt_id: 'attempt-2' }));
    expect(next).toMatchObject({ alive: true, launch_attempt_id: 'attempt-2' });
    expect(sessionExists(id)).toBe(true);
  });

  it('leaves the agent running as a process of its own, not of the process that started it', async () => {
    const { id, dir } = prepare();
    await startRecorded(startInput(id));

    const pid = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')).pid as number;
    const parent = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim());
    expect(parent).not.toBe(process.pid);
    expect(workerState(id, GRANT)).toMatchObject({ alive: true });
  });

  it('returns the exit of an agent that records it and ends', async () => {
    const { id } = prepare();
    const state = await workerStart(startInput(id, { agent: RECORDING_EXIT_AGENT }));
    expect(state).toMatchObject({ alive: false, exit: { code: 3, reason: 'done' } });
  });

  it('refuses an agent that ends without recording its run or its exit', async () => {
    const { id } = prepare();
    await expect(workerStart(startInput(id, { agent: EXITING_AGENT }))).rejects.toHaveProperty('code', 'agent_unavailable');
    expect(sessionExists(id)).toBe(false);
  });

  it('ends the session of an agent that keeps running without recording its run', async () => {
    const { id } = prepare();
    await expect(workerStart(startInput(id), 300)).rejects.toHaveProperty('code', 'agent_unavailable');
    expect(sessionExists(id)).toBe(false);
  });

  it('starts nothing when the expected attempt is not running', async () => {
    const { id, dir } = prepare();
    const state = await workerStart(startInput(id, { expect_attempt_id: 'attempt-old' }));

    expect(state).toMatchObject({ event: 'state', alive: false, drained: true });
    expect(sessionExists(id)).toBe(false);
    expect(existsSync(join(dir, 'start.json'))).toBe(false);
  });

  it('starts nothing when the expected attempt ended', async () => {
    const { id } = prepare();
    await startRecorded(startInput(id));
    await stopWorkerProcess(id, 2_000);

    const state = await workerStart(startInput(id, { expect_attempt_id: 'attempt-1' }));

    expect(state).toMatchObject({ event: 'state', alive: false, run: 1, launch_attempt_id: 'attempt-1' });
    expect(sessionExists(id)).toBe(false);
  });

  it('leaves a running agent of another attempt alone', async () => {
    const { id, dir } = prepare();
    await startRecorded(startInput(id));
    const pid = panePid(id);

    const state = await workerStart(startInput(id, { expect_attempt_id: 'attempt-old' }));

    expect(state).toMatchObject({ event: 'state', alive: false, run: 1, launch_attempt_id: 'attempt-1' });
    expect(sessionExists(id)).toBe(true);
    expect(panePid(id)).toBe(pid);
    expect(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')).pid).toBe(pid);
  });

  it('kills the agent that ignores SIGTERM and SIGHUP once the grace period has passed', async () => {
    const { id, dir } = prepare();
    await startRecorded(startInput(id, { agent: TERM_IGNORING_AGENT }));
    const deadline = Date.now() + 5_000;
    while (!existsSync(join(dir, 'ignores-stop')) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(existsSync(join(dir, 'ignores-stop'))).toBe(true);

    await stopWorkerProcess(id, 500);
    expect(workerState(id, GRANT)).toMatchObject({ alive: false });
    expect(sessionExists(id)).toBe(false);
  });

  it('stops the agent and ends its session', async () => {
    const { id } = prepare();
    await startRecorded(startInput(id));

    await stopWorkerProcess(id, 2_000);
    expect(workerState(id, GRANT)).toMatchObject({ alive: false });
    expect(sessionExists(id)).toBe(false);
  });
});

/**
 * Writes a run record whose pid is this process with the start identity of an earlier process, as a pid reused after the
 * agent ended leaves it.
 */
function writeReusedRun(dir: string): void {
  const own = currentStrictProcessStartIdentity(process.pid);
  expect(own).not.toBeNull();
  const earlier = (own as string).replace(/\d$/, (digit) => (digit === '1' ? '2' : '1'));
  writeFileSync(join(dir, 'run.json'), JSON.stringify({
    pid: process.pid,
    start_identity: earlier,
    run: 1,
    launch_attempt_id: 'attempt-1',
    started_at: new Date().toISOString(),
  }));
}

describe('a reused pid is not the worker', () => {
  it('reports the worker gone and never signals the process that holds the pid', async () => {
    const { id, dir } = prepare();
    writeReusedRun(dir);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);

    expect(workerState(id, GRANT)).toMatchObject({ alive: false, drained: true, run: 1 });
    await stopWorkerProcess(id, 1_000);
    expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
  });

  it('reports the worker gone when the pid can no longer be signalled and its start identity differs', async () => {
    const { id, dir } = prepare();
    writeReusedRun(dir);
    const denied = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0) throw denied;
      return true;
    });

    expect(workerState(id, GRANT)).toMatchObject({ alive: false, drained: true, run: 1 });
    await stopWorkerProcess(id, 1_000);
    expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
  });
});
