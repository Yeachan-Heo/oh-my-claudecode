/**
 * The host side of one remote worker's agent process: start, state and stop, and `drained`, the one check that says the worker has
 * nothing left with its leader. The worker directory and the team state root hold everything these read, and the tmux session of
 * the worker holds the agent, so separate connections to the host give the same answers.
 */
import { execFileSync } from 'child_process';
import { existsSync, lstatSync, readdirSync, rmSync } from 'fs';
import { join, relative, sep } from 'path';
import { allowedOps, isTrustedWorkspace, RemoteError } from '../../scripts/lib/remote-runs.mjs';
import { CLAUDE_HOOK_SETTINGS_PATH, workerWorktreeChangesOutside } from './git-worktree.js';
import {
  isWorktreeReady,
  readDelivered,
  readGrantSpec,
  remoteWorkerDir,
  requireGrantSpec,
  requireWorkerCeiling,
  touchContact,
  withWorkerLock,
  workerStateRoot,
} from './remote-host-store.js';
import { fileVersion, readJsonObjectOrNull, writeJsonAtomic } from './remote-files.js';
import {
  isRemoteHostFile,
  type RemoteRun,
  type RemoteStart,
  type RemoteWorkerSpec,
  type RemoteWorkerState,
} from './remote-protocol.js';
import {
  currentStrictProcessStartIdentity,
  isValidStrictProcessStartIdentity,
  observeProcessIdentity,
  type ProcessIdentityObservation,
} from './team-owner-epoch.js';

/** How long workerStart waits for the agent to record its run or to exit. */
const START_WAIT_MS = 15_000;
const START_POLL_MS = 50;
/**
 * How long stopWorkerProcess waits for the agent after SIGTERM before it sends SIGKILL to the process group. remote-exec stops its
 * agent and their descendants sooner (KILL_AFTER_MS there), so the exit record exists before this group signal.
 */
export const STOP_GRACE_MS = 5_000;
const STOP_POLL_MS = 50;
/** The tmux socket of the remote workers. The host sync types into the agent sessions on the same socket. */
export const TMUX_SOCKET = 'omc-remote';
/** The launch attempt and the provider session are names, never paths, so they use the same narrow set of characters. */
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** An outbox entry is <12 digits>-<id>.json, and its reply is replies/<id>.json. */
const OUTBOX_ENTRY_PATTERN = /^\d{12}-(.+)\.json$/;
const PROVIDER_FAILURE = 'provider-failure.json';

export interface WorkerStartInput extends RemoteStart {
  grant: string;
  worker_id: string;
  /** The launch attempt that must be running for the start to be refused when it is not; without it the start always happens. */
  expect_attempt_id?: string;
  /** The agent command, run in the worker's worktree. The caller builds it, so this file does not depend on how the agent is launched. */
  agent: { command: string; args: readonly string[] };
}

function agentIdentity(run: RemoteRun): ProcessIdentityObservation {
  const observed = observeProcessIdentity({ pid: run.pid, process_started_at: run.start_identity });
  if (observed !== 'unknown' || !isValidStrictProcessStartIdentity(run.start_identity)) return observed;
  // The pid may now belong to a process this user cannot signal, which the probe reports as unknown. Its start identity still
  // tells it apart from the agent: a readable identity that differs means the agent is gone.
  const current = currentStrictProcessStartIdentity(run.pid);
  return isValidStrictProcessStartIdentity(current) && current !== run.start_identity ? 'dead' : 'unknown';
}

function isRun(value: unknown): value is RemoteRun {
  if (typeof value !== 'object' || value === null) return false;
  const run = value as Partial<RemoteRun>;
  return Number.isSafeInteger(run.pid)
    && typeof run.start_identity === 'string'
    && Number.isSafeInteger(run.run)
    && typeof run.launch_attempt_id === 'string'
    && typeof run.started_at === 'string';
}

function readRun(dir: string): RemoteRun | null {
  const value = readJsonObjectOrNull(join(dir, 'run.json'), 'worker_state_invalid');
  if (value === null) return null;
  if (!isRun(value)) throw new RemoteError('worker_state_invalid', 'run.json does not hold a run record');
  return value;
}

function readExit(dir: string): RemoteWorkerState['exit'] {
  const exit = readJsonObjectOrNull(join(dir, 'exit.json'), 'worker_state_invalid');
  if (exit === null) return undefined;
  const { code, reason } = exit;
  if (!(code === null || Number.isSafeInteger(code)) || typeof reason !== 'string') {
    throw new RemoteError('worker_state_invalid', 'exit.json does not hold an exit record');
  }
  return { code: code as number | null, reason };
}

/** Runs tmux on the socket of the remote workers. Failures are thrown; callers decide which of them are not errors. */
function tmux(args: readonly string[]): string {
  return execFileSync('tmux', ['-L', TMUX_SOCKET, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
}

/** The `=` prefix makes the session match its name exactly, so tmux never picks another session by a shared prefix. */
function hasSession(workerId: string): boolean {
  try {
    tmux(['has-session', '-t', `=${workerId}`]);
    return true;
  } catch {
    return false;
  }
}

/** Ends the session of a worker. A session that is already gone is not an error. */
function killSession(workerId: string): void {
  try {
    tmux(['kill-session', '-t', `=${workerId}`]);
  } catch {
    // No session to end.
  }
}

/** Sends a signal. A process that has already ended is not an error; a negative pid signals its process group. */
function signalProcess(target: number, signal: NodeJS.Signals): void {
  try {
    process.kill(target, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

async function untilDead(run: RemoteRun, graceMs: number): Promise<void> {
  const deadline = Date.now() + graceMs;
  while (agentIdentity(run) !== 'dead' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
  }
}

/** The stat fields that change when the content of a file changes. */
interface StatKey {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

/** A file version as of the last check of its worker directory, with the stat it was read under. */
interface FileMemo extends StatKey {
  version: string | null;
}

/** The file versions of each worker directory as of its last check, keyed by the directory. Each check replaces its entry, so removed files drop out. */
const fileMemo = new Map<string, Map<string, FileMemo>>();

/** The stat of a file, or undefined when it cannot be stat'ed; fileVersion then decides what that means. */
function statKey(path: string): StatKey | undefined {
  try {
    const stat = lstatSync(path);
    return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
  } catch {
    return undefined;
  }
}

/** The names in a directory, or none when the directory does not exist. */
function fileNames(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

/** The paths of the files and links under a directory, in name order. Directories are walked, links are not followed. A missing directory has none. */
function listEntries(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listEntries(path) : [path];
  });
}

/**
 * Whether the worker has nothing left with its leader: the agent is gone, every outbox entry has its reply, and every file the host
 * exchanges for the worker is recorded in delivered.json at its current version. A removed provider failure blocks until its removal
 * is recorded. Paths in delivered.json are relative to the team state root. A file is hashed again only when its size, mtime or ctime
 * changed since the last check of the worker, so a check of an unchanged worker reads no file content.
 */
export function workerDrained(workerId: string, spec: Pick<RemoteWorkerSpec, 'team' | 'worker'>, agentAlive: boolean): boolean {
  if (agentAlive) return false;
  const dir = remoteWorkerDir(workerId);
  for (const name of fileNames(join(dir, 'outbox'))) {
    const entry = OUTBOX_ENTRY_PATTERN.exec(name);
    if (entry !== null && !existsSync(join(dir, 'replies', `${entry[1]}.json`))) return false;
  }
  const stateRoot = workerStateRoot(workerId, spec.team);
  const delivered = readDelivered(workerId);
  const workerRoot = join(stateRoot, 'workers', spec.worker);
  const previous = fileMemo.get(workerRoot) ?? new Map<string, FileMemo>();
  const current = new Map<string, FileMemo>();
  let settled = true;
  for (const path of listEntries(workerRoot)) {
    const rel = relative(stateRoot, path).split(sep).join('/');
    if (!isRemoteHostFile(spec.worker, rel)) continue;
    // The stat is read before the file, so a write in between changes the stat and the next check hashes the file again.
    const key = statKey(path);
    const memo = previous.get(path);
    const version = key !== undefined && memo !== undefined && memo.size === key.size && memo.mtimeMs === key.mtimeMs && memo.ctimeMs === key.ctimeMs
      ? memo.version
      : fileVersion(path);
    if (key !== undefined) current.set(path, { ...key, version });
    if (delivered[rel]?.sha256 !== version) {
      settled = false;
      break;
    }
  }
  fileMemo.set(workerRoot, current);
  if (!settled) return false;
  const failure = `workers/${spec.worker}/${PROVIDER_FAILURE}`;
  return fileVersion(join(stateRoot, failure)) !== null || delivered[failure] === undefined || delivered[failure]?.sha256 === null;
}

/** The head of the worktree, or undefined when git cannot read it. */
function worktreeHead(worktree: string): string | undefined {
  try {
    return execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

/**
 * Starts the agent of a prepared worker in its tmux session, in its worktree, and waits until the agent records its run or exits. The
 * agent outlives the connection that started it. A start that expects another attempt than the running one starts nothing, and so does
 * a start of an attempt that has started here before.
 */
export async function workerStart(input: WorkerStartInput, waitMs = START_WAIT_MS): Promise<RemoteWorkerState> {
  const { grant, worker_id: workerId, agent } = input;
  if (!allowedOps(grant).includes('worker')) throw new RemoteError('op_not_allowed', `grant ${grant} may not run worker operations`);
  for (const id of [input.launch_attempt_id, input.resume_session_id, input.expect_attempt_id]) {
    if (id !== undefined && !ATTEMPT_ID_PATTERN.test(id)) {
      throw new RemoteError('bad_request', 'an attempt or session id uses letters, digits, _ and -, at most 128 characters');
    }
  }
  return withWorkerLock(workerId, async () => {
    const stored = requireGrantSpec(workerId, grant);
    requireWorkerCeiling();
    if (!isTrustedWorkspace(stored.repo)) {
      throw new RemoteError('workspace_not_trusted', 'the repository is not on the trusted list of this host');
    }
    touchContact(workerId);
    const dir = remoteWorkerDir(workerId);
    const previous = readRun(dir);
    const live = previous !== null && agentIdentity(previous) !== 'dead';
    if (input.expect_attempt_id !== undefined && (!live || previous?.launch_attempt_id !== input.expect_attempt_id)) {
      return { ...workerState(workerId, grant), alive: false };
    }
    if (live) return { ...workerState(workerId, grant), reused: true };
    // The attempt has started here already: its reply may have been lost. Answer with its run; no second agent starts.
    if (previous !== null && previous.launch_attempt_id === input.launch_attempt_id) return workerState(workerId, grant);

    if (!isWorktreeReady(workerId)) throw new RemoteError('worker_not_prepared', 'the worker has no ready worktree; prepare it first');
    const worktree = join(dir, 'worktree');
    rmSync(join(dir, 'exit.json'), { force: true });
    const start: RemoteStart = {
      launch_attempt_id: input.launch_attempt_id,
      ...(input.resume_session_id === undefined ? {} : { resume_session_id: input.resume_session_id }),
    };
    writeJsonAtomic(join(dir, 'start.json'), start);
    killSession(workerId);
    try {
      tmux([
        '-f', '/dev/null', 'new-session', '-d', '-s', workerId, '-c', worktree, agent.command, ...agent.args,
        ';', 'set-option', '-t', workerId, 'status', 'off',
        ';', 'set-option', '-t', workerId, 'prefix', 'None',
        ';', 'set-option', '-t', workerId, 'mouse', 'off',
      ]);
    } catch {
      throw new RemoteError('agent_unavailable', 'tmux could not start the agent of this worker');
    }

    const recorded = (): boolean => readRun(dir)?.launch_attempt_id === input.launch_attempt_id || existsSync(join(dir, 'exit.json'));
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (recorded()) break;
      if (Date.now() >= deadline || !hasSession(workerId)) {
        // The agent may have recorded its run or its exit after the last check and ended before the session check.
        if (recorded()) break;
        killSession(workerId);
        throw new RemoteError('agent_unavailable', 'the agent neither recorded its run nor exited');
      }
      await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
    }
    return workerState(workerId, grant);
  });
}

/** The state of a worker of this grant from its files and the agent's process. A worker of another grant is reported as missing. */
export function workerState(workerId: string, grant: string): RemoteWorkerState {
  const spec = readGrantSpec(workerId, grant);
  if (spec === null) return { event: 'state', alive: false, drained: true, missing: true };
  const dir = remoteWorkerDir(workerId);
  const run = readRun(dir);
  const alive = run !== null && agentIdentity(run) !== 'dead';
  const state: RemoteWorkerState = { event: 'state', alive, drained: workerDrained(workerId, spec, alive) };
  if (run !== null) {
    state.run = run.run;
    state.launch_attempt_id = run.launch_attempt_id;
    if (run.started === true) state.started = true;
  }
  const worktree = join(dir, 'worktree');
  if (existsSync(worktree)) {
    const head = worktreeHead(worktree);
    if (head !== undefined) state.head = head;
    state.dirty = workerWorktreeChangesOutside(worktree, (path, status) => path === CLAUDE_HOOK_SETTINGS_PATH && status === '??').changed;
  }
  const exit = readExit(dir);
  if (exit !== undefined) state.exit = exit;
  return state;
}

/**
 * Stops the agent of a worker and ends its tmux session. The agent gets SIGTERM, then SIGKILL to its process group after `graceMs` if
 * it is still there. Only an agent whose identity matches its run record is signalled; a pid that now belongs to another process is never signalled.
 */
export async function stopWorkerProcess(workerId: string, graceMs = STOP_GRACE_MS): Promise<void> {
  const run = readRun(remoteWorkerDir(workerId));
  if (run !== null && agentIdentity(run) === 'matching') {
    signalProcess(run.pid, 'SIGTERM');
    await untilDead(run, graceMs);
    if (agentIdentity(run) === 'matching') signalProcess(-run.pid, 'SIGKILL');
    await untilDead(run, graceMs);
  }
  killSession(workerId);
}
