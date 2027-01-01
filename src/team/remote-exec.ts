/**
 * `omc team remote-exec <worker home>`: the process a remote worker runs in its tmux session on this host. It takes a run slot of
 * the worker's grant, starts the agent in the worker's worktree, records the run, types the leader's startup command once the agent
 * is ready, and keeps the agent while the leader keeps contacting the host. It always ends by writing the exit record and then
 * freeing the slot.
 */
import { type ChildProcess, spawn } from 'child_process';
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'fs';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join } from 'path';
import { acquireSlot, allowedOps, RemoteError, releaseSlot } from '../../scripts/lib/remote-runs.mjs';
import { assignTrees, type ProcessRow, readProcessTable } from '../platform/process-table.js';
import { getPromptModeArgs, isPromptModeAgent } from './model-contract.js';
import { buildRemoteAgentLaunch, type RemoteAgentLaunch, type RemoteAgentLaunchDeps } from './remote-exec-launch.js';
import { readJsonObjectOrNull, writeJsonAtomic } from './remote-files.js';
import { STOP_GRACE_MS } from './remote-host-run.js';
import {
  remoteWorkerDir,
  requireGrantSpec,
  requireWorkerCeiling,
  type StoredWorkerSpec,
  workerStateRoot,
} from './remote-host-store.js';
import { REMOTE_CONTACT_LIMIT_MS, REMOTE_WORKER_ID_PATTERN, type RemoteRun, type RemoteStart } from './remote-protocol.js';
import { deliverRemoteStart, remoteAgentScreen } from './remote-startup.js';
import { buildStartupInboxTrigger, getWorkerStartupEvidencePolicy } from './runtime-v2.js';
import { currentStrictProcessStartIdentity, observeProcessIdentity } from './team-owner-epoch.js';
import type { StartupScreen } from './tmux-session.js';
import { findCodexWorkerConversation, type WorkerConversation } from './worker-conversation.js';

/** How often the leader's contact is checked. */
const CONTACT_CHECK_MS = 60_000;
/** While no Codex rollout of the run is found, it is looked for this often. */
const CODEX_POLL_MS = 30_000;
/** Rollouts are matched from this long before the run started: the start record and the rollout clock may differ. */
const CODEX_START_SLACK_MS = 5_000;
/**
 * A stopped agent, and its descendants that are still running, get SIGKILL after this long. The host signals the process group once
 * STOP_GRACE_MS has passed, so this is shorter: the exit record is written before the group is signalled.
 */
const KILL_AFTER_MS = STOP_GRACE_MS - 2_000;
/** After the agent has ended, its descendants that are still running are checked this often. */
const SETTLE_POLL_MS = 100;
const DIR_MODE = 0o700;
/** The variable that names the launch attempt of a worker. The launch sets it for the agent, and the agent's children inherit it. */
const LAUNCH_ATTEMPT_VARIABLE = 'OMC_WORKER_LAUNCH_ATTEMPT_ID';

export interface RemoteExecOptions {
  /** How long the leader may go without contacting the host before the agent is stopped. Defaults to 24 hours. */
  contactLimitMs?: number;
  /** How often the contact is checked. Defaults to a minute. */
  checkMs?: number;
  /** The host services of the launch. The defaults are the real ones; tests replace them. */
  deps?: Partial<RemoteAgentLaunchDeps>;
  /** The OMC CLI that the `omc` command of the worker runs. Defaults to the CLI that runs this process. */
  cli?: string;
  /** The screen the startup command is typed into. Defaults to the tmux session of the worker; tests replace it. */
  screen?: StartupScreen;
}

/** The text of the `omc` command of a worker: the CLI, run by the node that runs this process, with the arguments it is given. */
export function omcCommandScript(node: string, cli: string): string {
  const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;
  return `#!/bin/sh\nexec ${quote(node)} ${quote(cli)} "$@"\n`;
}

/** The root of the remote runner and the worker id of a worker home, `<root>/remote-workers/<worker_id>`. */
function workerOfHome(home: string): { root: string; workerId: string } {
  const workerId = basename(home);
  const workers = dirname(home);
  if (!isAbsolute(home) || basename(workers) !== 'remote-workers' || !REMOTE_WORKER_ID_PATTERN.test(workerId)) {
    throw new Error('remote-exec needs the home of a remote worker: <root>/remote-workers/<worker_id>');
  }
  return { root: dirname(workers), workerId };
}

function startOf(dir: string): RemoteStart {
  const record = readJsonObjectOrNull(join(dir, 'start.json'), 'worker_state_invalid');
  if (record === null || typeof record.launch_attempt_id !== 'string') {
    throw new RemoteError('worker_state_invalid', 'start.json does not hold a launch attempt');
  }
  const resume = record.resume_session_id;
  return {
    launch_attempt_id: record.launch_attempt_id,
    ...(typeof resume === 'string' ? { resume_session_id: resume } : {}),
  };
}

function recordExit(dir: string, code: number | null, reason: string): void {
  writeJsonAtomic(join(dir, 'exit.json'), { code, reason });
}

/** The last contact of the leader: the mtime of the contact file, or the start of the run while there is none. */
function lastContactMs(dir: string, startedMs: number): number {
  const path = join(dir, 'contact');
  return existsSync(path) ? statSync(path).mtimeMs : startedMs;
}

/**
 * Writes run.json for a new run: this process is the run, and its run number is one above the previous run's. `started` is set when the
 * run needs no startup command, as for a prompt-mode agent.
 */
function writeRunRecord(
  dir: string,
  record: { identity: string; launchAttemptId: string; startedMs: number; fresh: boolean; started: boolean },
): void {
  const previous = readJsonObjectOrNull(join(dir, 'run.json'), 'worker_state_invalid');
  const previousRun: unknown = previous === null ? 0 : previous.run;
  if (!Number.isSafeInteger(previousRun)) throw new RemoteError('worker_state_invalid', 'run.json does not hold a run number');
  const run: RemoteRun = {
    pid: process.pid,
    start_identity: record.identity,
    run: (previousRun as number) + 1,
    launch_attempt_id: record.launchAttemptId,
    started_at: new Date(record.startedMs).toISOString(),
    fresh: record.fresh,
  };
  if (record.started) run.started = true;
  writeJsonAtomic(join(dir, 'run.json'), run);
}

/** Marks the run of this process as started: its agent has received the leader's command. */
function markRunStarted(dir: string): void {
  const run = readJsonObjectOrNull(join(dir, 'run.json'), 'worker_state_invalid');
  if (run === null) throw new RemoteError('worker_state_invalid', 'run.json does not exist');
  writeJsonAtomic(join(dir, 'run.json'), { ...run, started: true });
}

/**
 * Records the Codex rollout of the run as the worker's conversation, once it is found. Resolves whether it was found. Nothing is written
 * once `stillRunning` is false: a search that ends after the run has ended must not record the conversation of a later run.
 */
async function recordCodexConversation(
  workerId: string,
  spec: StoredWorkerSpec,
  launch: RemoteAgentLaunch,
  start: RemoteStart,
  startedMs: number,
  stillRunning: () => boolean,
): Promise<boolean> {
  const codexHome = launch.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  const found = await findCodexWorkerConversation({
    codexHome,
    workerCwd: launch.cwd,
    launchAttemptId: start.launch_attempt_id,
    startedAfterMs: startedMs - CODEX_START_SLACK_MS,
    exclusiveCwd: true,
  });
  if (found === null || !stillRunning()) return false;
  const record: WorkerConversation = {
    schema_version: 1,
    provider: 'codex',
    session_id: found.sessionId,
    transcript_path: found.transcriptPath,
    cwd: launch.cwd,
    launch_attempt_id: start.launch_attempt_id,
    host_pid: null,
    source: 'rollout',
    recorded_at: new Date().toISOString(),
  };
  const workerDir = join(workerStateRoot(workerId, spec.team), 'workers', spec.worker);
  mkdirSync(workerDir, { recursive: true, mode: DIR_MODE });
  writeJsonAtomic(join(workerDir, 'provider-session.json'), record);
  return true;
}

/** A process together with the start identity it had when it was listed: only that incarnation is ever signalled. */
interface ProcessRef {
  pid: number;
  process_started_at: string;
}

/**
 * The descendants of the agent, each with its start identity: the processes that a second read of the process table still puts under
 * the agent, so a pid reused between the reads is not taken for a descendant, and the processes of the launch attempt that have lost
 * their parent. Empty when the table cannot be read. When the second read fails, only the processes of the launch attempt are kept.
 */
async function agentDescendants(agentPid: number, launchAttemptId: string): Promise<ProcessRef[]> {
  const descendantPids = (table: ReadonlyMap<number, ProcessRow>): number[] =>
    (assignTrees(table, [{ key: 'agent', pid: agentPid }]).get('agent') ?? []).filter((pid) => pid !== agentPid);
  const first = await readProcessTable();
  if (first === null) return [];
  const underAgent = descendantPids(first);
  const listed = underAgent.flatMap((pid) => {
    const identity = currentStrictProcessStartIdentity(pid);
    return identity === null ? [] : [{ pid, process_started_at: identity }];
  });
  const orphans = await launchAttemptOrphans(first, agentPid, launchAttemptId, new Set(underAgent));
  const second = await readProcessTable();
  const still = new Set(second === null ? [] : descendantPids(second));
  return [...listed.filter((ref) => still.has(ref.pid)), ...orphans];
}

/**
 * The processes of the launch attempt that are no longer under the agent, because their parent ended before the listing. Linux only:
 * the environment of a process names the launch attempt that started it. A process whose environment cannot be read is not taken. The
 * agent, this process, their ancestors and the processes already listed under the agent are never taken.
 */
async function launchAttemptOrphans(
  table: ReadonlyMap<number, ProcessRow>,
  agentPid: number,
  launchAttemptId: string,
  underAgent: ReadonlySet<number>,
): Promise<ProcessRef[]> {
  if (process.platform !== 'linux') return [];
  const ancestors = ancestorsOf(table, process.pid);
  const candidates = [...table.keys()].filter((pid) => pid !== agentPid && !underAgent.has(pid) && !ancestors.has(pid));
  const found = await Promise.all(candidates.map(async (pid) => {
    // The identity is read before the environment. A pid reused in between then gives an identity that signalSame refuses, and a
    // process whose environment was read is the one the identity names.
    const identity = currentStrictProcessStartIdentity(pid);
    if (identity === null || !(await startedUnderLaunchAttempt(pid, launchAttemptId))) return null;
    return { pid, process_started_at: identity };
  }));
  return found.filter((ref): ref is ProcessRef => ref !== null);
}

/** The process and its ancestors in the table. The walk stops at a missing parent or at a pid it has seen. */
function ancestorsOf(table: ReadonlyMap<number, ProcessRow>, pid: number): Set<number> {
  const found = new Set<number>([pid]);
  let parent = table.get(pid)?.ppid;
  while (parent !== undefined && !found.has(parent)) {
    found.add(parent);
    parent = table.get(parent)?.ppid;
  }
  return found;
}

/** Whether the environment of a process, as it was when the process started, names the launch attempt. Unreadable is not a match. */
async function startedUnderLaunchAttempt(pid: number, launchAttemptId: string): Promise<boolean> {
  try {
    const entries = (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0');
    return entries.includes(`${LAUNCH_ATTEMPT_VARIABLE}=${launchAttemptId}`);
  } catch {
    return false;
  }
}

/** Signals a process only while it still has the identity it was listed with. A process that has already ended is not an error. */
function signalSame(ref: ProcessRef, signal: NodeJS.Signals): void {
  if (observeProcessIdentity(ref) !== 'matching') return;
  try {
    process.kill(ref.pid, signal);
  } catch {
    // It ended between the identity check and the signal.
  }
}

/**
 * Runs the agent until it ends, or until it is stopped: by SIGTERM or SIGHUP from its session or from a revoke, or because the
 * leader has not contacted the host for contactLimitMs. A stop sends SIGTERM to the agent and its descendants, and SIGKILL to those
 * still running after KILL_AFTER_MS. Resolves once the exit record is written.
 */
function superviseAgent(
  dir: string,
  workerId: string,
  spec: StoredWorkerSpec,
  start: RemoteStart,
  launch: RemoteAgentLaunch,
  identity: string,
  options: RemoteExecOptions,
): Promise<void> {
  const contactLimitMs = options.contactLimitMs ?? REMOTE_CONTACT_LIMIT_MS;
  const checkMs = options.checkMs ?? CONTACT_CHECK_MS;
  return new Promise<void>((resolve, reject) => {
    const intervals = new Set<NodeJS.Timeout>();
    let killTimer: NodeJS.Timeout | undefined;
    let spawned = false;
    let exited = false;
    let exitCode: number | null = null;
    let finished = false;
    let stopReason: string | undefined;
    let terminating = false;
    let collected = false;
    let killed = false;
    let descendants: ProcessRef[] = [];

    const onSignal = (): void => stop('terminated');
    const removeSignalListeners = (): void => {
      process.off('SIGTERM', onSignal);
      process.off('SIGHUP', onSignal);
    };
    // Registered before the spawn, so a stop that arrives while the agent starts is not lost.
    process.on('SIGTERM', onSignal);
    process.on('SIGHUP', onSignal);

    let child: ChildProcess;
    try {
      child = spawn(launch.binary, launch.args, { cwd: launch.cwd, env: launch.env, stdio: 'inherit' });
    } catch (error) {
      removeSignalListeners();
      reject(new RemoteError('agent_unavailable', error instanceof Error ? error.message : String(error)));
      return;
    }

    /** Still-running descendants from the listing at the stop. The agent itself is not one of them. */
    const survivors = (): ProcessRef[] => descendants.filter((ref) => observeProcessIdentity(ref) === 'matching');

    /** Ends the run once the agent has ended and, after a stop, its descendants are gone or were killed. */
    const finishIfDone = (): void => {
      if (finished || !exited) return;
      if (stopReason !== undefined && !killed && (!collected || survivors().length > 0)) return;
      finished = true;
      for (const timer of intervals) clearInterval(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      removeSignalListeners();
      recordExit(dir, exitCode, stopReason ?? 'agent_exited');
      resolve();
    };

    const killAll = (): void => {
      killTimer = undefined;
      killed = true;
      if (!exited) child.kill('SIGKILL');
      for (const ref of descendants) signalSame(ref, 'SIGKILL');
      finishIfDone();
    };

    /**
     * Lists the descendants before any signal is sent: once the agent has ended, its children are no longer under it. SIGTERM goes
     * to the agent and to each listed descendant, and SIGKILL follows after KILL_AFTER_MS whatever the agent does.
     */
    const terminate = (): void => {
      const agentPid = child.pid;
      if (terminating || agentPid === undefined) return;
      terminating = true;
      killTimer = setTimeout(killAll, KILL_AFTER_MS);
      void agentDescendants(agentPid, start.launch_attempt_id).then((found) => {
        collected = true;
        descendants = found;
        if (!exited && !killed) child.kill('SIGTERM');
        for (const ref of found) signalSame(ref, killed ? 'SIGKILL' : 'SIGTERM');
        finishIfDone();
      });
    };

    const stop = (reason: string): void => {
      if (stopReason !== undefined) return;
      stopReason = reason;
      if (spawned) terminate();
    };

    /**
     * Types the leader's command into the agent once its screen is ready, then marks the run started. A start that ends with a reason
     * stops the agent with that reason. The screen reads as gone once the agent has ended or is being stopped.
     */
    const startCommand = (): void => {
      const gone = (): boolean => exited || stopReason !== undefined;
      const screen = options.screen ?? remoteAgentScreen(workerId, spec.agent, gone);
      void deliverRemoteStart({
        screen,
        message: buildStartupInboxTrigger(dir, spec.team, spec.worker, start.launch_attempt_id),
        resumeChoice: spec.agent === 'claude' && !launch.fresh,
        policy: getWorkerStartupEvidencePolicy(spec.agent),
        onStarted: () => {
          if (!gone()) markRunStarted(dir);
        },
      })
        .then((result) => {
          if (!result.ok && !exited) stop(result.reason);
        })
        .catch((error: unknown) => {
          console.error(error instanceof Error ? error.message : String(error));
          if (!exited) stop('start_failed');
        });
    };

    child.once('error', (error) => {
      if (spawned) {
        console.error(error.message);
        return;
      }
      removeSignalListeners();
      reject(new RemoteError('agent_unavailable', error.message));
    });

    child.once('spawn', () => {
      spawned = true;
      const startedMs = Date.now();
      intervals.add(setInterval(() => {
        if (stopReason === undefined && Date.now() - lastContactMs(dir, startedMs) > contactLimitMs) stop('leader_gone');
      }, checkMs));
      if (spec.agent === 'codex') {
        // A search is started only once the previous one has ended, so slow searches do not pile up.
        let searching = false;
        const poll: NodeJS.Timeout = setInterval(() => {
          if (searching) return;
          searching = true;
          void recordCodexConversation(workerId, spec, launch, start, startedMs, () => !finished)
            .then((recorded) => {
              if (recorded) clearInterval(poll);
            })
            .catch((error: unknown) => {
              console.error(error instanceof Error ? error.message : String(error));
            })
            .finally(() => {
              searching = false;
            });
        }, CODEX_POLL_MS);
        intervals.add(poll);
      }
      const promptMode = isPromptModeAgent(spec.agent);
      try {
        writeRunRecord(dir, { identity, launchAttemptId: start.launch_attempt_id, startedMs, fresh: launch.fresh, started: promptMode });
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        stop('start_failed');
      }
      if (stopReason !== undefined) terminate();
      else if (!promptMode) startCommand();
    });

    child.once('exit', (code) => {
      exited = true;
      exitCode = code;
      finishIfDone();
      if (!finished) intervals.add(setInterval(finishIfDone, SETTLE_POLL_MS));
    });
  });
}

/** Starts the agent of a run that holds its slot. Every outcome is recorded by the exit record, or by the error it throws. */
async function runAgent(
  dir: string,
  workerId: string,
  spec: StoredWorkerSpec,
  start: RemoteStart,
  env: NodeJS.ProcessEnv,
  options: RemoteExecOptions,
): Promise<void> {
  if (!allowedOps(spec.grant).includes('worker')) {
    throw new RemoteError('op_not_allowed', `grant ${spec.grant} may not run worker operations`);
  }
  requireWorkerCeiling();
  if (spec.initial_prompt && getPromptModeArgs(spec.agent, spec.initial_prompt).length === 0) {
    throw new RemoteError('initial_prompt_unsupported', `agent ${spec.agent} has no prompt mode, so the initial prompt of the worker cannot be given`);
  }
  const cli = options.cli ?? process.argv[1];
  if (cli === undefined) throw new Error('the path of the OMC CLI is unknown');

  let launch: RemoteAgentLaunch;
  try {
    launch = buildRemoteAgentLaunch({ home: dir, spec, start, env, deps: options.deps });
  } catch (error) {
    throw new RemoteError('agent_unavailable', error instanceof Error ? error.message : String(error));
  }
  const identity = currentStrictProcessStartIdentity(process.pid);
  if (identity === null) {
    throw new RemoteError('identity_unreadable', 'the start identity of this process cannot be read, so the run cannot be recorded');
  }

  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true, mode: DIR_MODE });
  const command = join(bin, 'omc');
  writeFileSync(command, omcCommandScript(process.execPath, cli), { mode: 0o700 });
  chmodSync(command, 0o700);

  await superviseAgent(dir, workerId, spec, start, launch, identity, options);
}

/**
 * Runs the remote worker whose home is given: takes a run slot of its grant, runs the agent, and writes the exit record. A start that
 * cannot run writes the reason in the exit record instead of the agent. The slot is freed last, after the exit record.
 */
export async function runRemoteExec(home: string, options: RemoteExecOptions = {}): Promise<void> {
  const { root, workerId } = workerOfHome(home);
  // The agent keeps the environment of its caller. This process points its own state at the home's root, and restores it after.
  const agentEnv: NodeJS.ProcessEnv = { ...process.env };
  const inheritedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = root;
  const dir = remoteWorkerDir(workerId);
  let slot: string | undefined;
  try {
    const stored = readJsonObjectOrNull(join(dir, 'spec.json'), 'worker_state_invalid');
    if (stored === null || typeof stored.grant !== 'string') {
      throw new RemoteError('worker_not_found', 'the worker home has no spec');
    }
    const spec = requireGrantSpec(workerId, stored.grant);
    const start = startOf(dir);
    slot = acquireSlot(spec.grant, { pid: process.pid, id: workerId, started: new Date().toISOString(), workspace: spec.repo });
    if (slot === undefined) throw new RemoteError('grant_limit', 'every run slot of the grant is held');
    await runAgent(dir, workerId, spec, start, agentEnv, options);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    recordExit(dir, 1, error instanceof RemoteError ? error.code : 'start_failed');
  } finally {
    releaseSlot(slot, workerId);
    if (inheritedOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = inheritedOmcHome;
  }
}
