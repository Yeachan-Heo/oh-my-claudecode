/**
 * `omc team remote-exec <worker home>`: the process a remote worker runs in its tmux session on this host. It takes a run slot of
 * the worker's grant, starts the agent in the worker's worktree, records the run, and keeps the agent while the leader keeps
 * contacting the host. It always ends by writing the exit record and then freeing the slot.
 */
import { spawn } from 'child_process';
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join } from 'path';
import { acquireSlot, allowedOps, RemoteError, releaseSlot } from '../../scripts/lib/remote-runs.mjs';
import { getPromptModeArgs } from './model-contract.js';
import { buildRemoteAgentLaunch, type RemoteAgentLaunch, type RemoteAgentLaunchDeps } from './remote-exec-launch.js';
import { readJsonObjectOrNull, writeJsonAtomic } from './remote-files.js';
import {
  remoteWorkerDir,
  requireGrantSpec,
  requireWorkerCeiling,
  type StoredWorkerSpec,
  workerStateRoot,
} from './remote-host-store.js';
import { REMOTE_CONTACT_LIMIT_MS, REMOTE_WORKER_ID_PATTERN, type RemoteRun, type RemoteStart } from './remote-protocol.js';
import { currentStrictProcessStartIdentity } from './team-owner-epoch.js';
import { findCodexWorkerConversation, type WorkerConversation } from './worker-conversation.js';

/** How often the leader's contact is checked. */
const CONTACT_CHECK_MS = 60_000;
/** While no Codex rollout of the run is found, it is looked for this often. */
const CODEX_POLL_MS = 30_000;
/** Rollouts are matched from this long before the run started: the start record and the rollout clock may differ. */
const CODEX_START_SLACK_MS = 5_000;
/** A stopped agent that is still running after this long gets SIGKILL. */
const KILL_AFTER_MS = 5_000;
const DIR_MODE = 0o700;

export interface RemoteExecOptions {
  /** How long the leader may go without contacting the host before the agent is stopped. Defaults to 24 hours. */
  contactLimitMs?: number;
  /** How often the contact is checked. Defaults to a minute. */
  checkMs?: number;
  /** The host services of the launch. The defaults are the real ones; tests replace them. */
  deps?: Partial<RemoteAgentLaunchDeps>;
  /** The OMC CLI that the `omc` command of the worker runs. Defaults to the CLI that runs this process. */
  cli?: string;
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

/** Writes run.json for a new run: this process is the run, and its run number is one above the previous run's. */
function writeRunRecord(dir: string, record: { identity: string; launchAttemptId: string; startedMs: number; fresh: boolean }): void {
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
  writeJsonAtomic(join(dir, 'run.json'), run);
}

/** Records the Codex rollout of the run as the worker's conversation, once it is found. Returns whether it was found. */
function recordCodexConversation(
  workerId: string,
  spec: StoredWorkerSpec,
  launch: RemoteAgentLaunch,
  start: RemoteStart,
  startedMs: number,
): boolean {
  const codexHome = launch.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  const found = findCodexWorkerConversation({
    codexHome,
    workerCwd: launch.cwd,
    launchAttemptId: start.launch_attempt_id,
    startedAfterMs: startedMs - CODEX_START_SLACK_MS,
    exclusiveCwd: true,
  });
  if (found === null) return false;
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

/**
 * Runs the agent until it ends, or until it is stopped: by SIGTERM or SIGHUP from its session or from a revoke, or because the
 * leader has not contacted the host for contactLimitMs. Resolves once the exit record is written.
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
    const child = spawn(launch.binary, launch.args, { cwd: launch.cwd, env: launch.env, stdio: 'inherit' });
    const intervals = new Set<NodeJS.Timeout>();
    const timeouts = new Set<NodeJS.Timeout>();
    let spawned = false;
    let stopReason: string | undefined;

    const stop = (reason: string): void => {
      if (stopReason !== undefined) return;
      stopReason = reason;
      if (!spawned) return;
      child.kill('SIGTERM');
      if (reason === 'leader_gone') {
        const killTimer = setTimeout(() => {
          child.kill('SIGKILL');
        }, KILL_AFTER_MS);
        timeouts.add(killTimer);
      }
    };
    const onSignal = (): void => stop('terminated');
    const removeSignalListeners = (): void => {
      process.off('SIGTERM', onSignal);
      process.off('SIGHUP', onSignal);
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGHUP', onSignal);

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
        const poll: NodeJS.Timeout = setInterval(() => {
          try {
            if (recordCodexConversation(workerId, spec, launch, start, startedMs)) clearInterval(poll);
          } catch (error) {
            console.error(error instanceof Error ? error.message : String(error));
          }
        }, CODEX_POLL_MS);
        intervals.add(poll);
      }
      try {
        writeRunRecord(dir, { identity, launchAttemptId: start.launch_attempt_id, startedMs, fresh: launch.fresh });
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        stop('start_failed');
      }
      if (stopReason !== undefined) child.kill('SIGTERM');
    });

    child.once('exit', (code) => {
      for (const timer of intervals) clearInterval(timer);
      for (const timer of timeouts) clearTimeout(timer);
      removeSignalListeners();
      recordExit(dir, code, stopReason ?? 'agent_exited');
      resolve();
    });
  });
}

/** Starts the agent of a run that holds its slot. Every outcome is recorded by the exit record, or by the error it throws. */
async function runAgent(
  dir: string,
  workerId: string,
  spec: StoredWorkerSpec,
  start: RemoteStart,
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
    launch = buildRemoteAgentLaunch({ home: dir, spec, start, env: process.env, deps: options.deps });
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
    await runAgent(dir, workerId, spec, start, options);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    recordExit(dir, 1, error instanceof RemoteError ? error.code : 'start_failed');
  } finally {
    releaseSlot(slot, workerId);
  }
}
