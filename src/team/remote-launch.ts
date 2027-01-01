/**
 * The launch of the panel of a remote worker on the leader. The panel is `omc team remote-attach --spec <remote.json>` run by node:
 * the descriptor names it, isRemoteLaunch tells it from any other program, and remote.json holds the spec the panel reads.
 */
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { rm } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { RemoteError } from '../../scripts/lib/remote-runs.mjs';
import { loadSshHosts, type SshHost } from '../lib/ssh-hosts.js';
import { attestWorkerBinary } from './binary-attestation.js';
import { type CliAgentType, validateWorkerLaunchDescriptor } from './model-contract.js';
import { isBuiltinAgentType } from './providers.js';
import { fetchRemoteBranch } from './remote-branch.js';
import { writeJsonAtomic } from './remote-files.js';
import { readRemoteLink, type RemoteLinkRecord, remoteLinkFileExists, writeRemoteLink } from './remote-link.js';
import { REMOTE_ATTACH_ARGS, REMOTE_WORKER_ID_PATTERN, type RemoteLaunchSpec } from './remote-protocol.js';
import { HOST_JSON_MAX_BYTES } from './remote-sync-wire.js';
import { transfer, type TransferReply } from './remote-transfer.js';
import { resolveRuntimeCliPath } from './runtime-owner-client.js';
import { absPath, assertTeamStatePathSafe, TeamPaths } from './state-paths.js';
import type { WorkerInfo, WorkerLaunchDescriptor } from './types.js';

/** The path of the remote.json of a worker, in the team state of the leader. */
export function remoteSpecPath(leaderCwd: string, teamName: string, workerName: string): string {
  return join(absPath(leaderCwd, TeamPaths.workerDir(teamName, workerName)), 'remote.json');
}

const PANEL_CONFIG_ENV_KEYS = ['OMC_HOME', 'XDG_CONFIG_HOME'] as const;

/**
 * The leader's variables that choose the OMC config root. The panel of a remote worker starts under a clean environment, so without them
 * it reads ssh-hosts.json from the default directory. A variable that is unset or empty is not passed.
 */
export function remotePanelConfigEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const passed: Record<string, string> = {};
  for (const key of PANEL_CONFIG_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined && value !== '') passed[key] = value;
  }
  return passed;
}

/**
 * The descriptor of the panel of a remote worker: node runs the OMC CLI beside the runtime CLI with `team remote-attach --spec <specPath>`.
 * The runtime CLI builds it too, when it recovers a worker, so the CLI is not taken from the process that builds the descriptor.
 * The attestation, when OMC_WORKER_BINARY_ATTEST=1, is of node; the agent itself is checked on the host.
 */
export function buildRemoteLaunchDescriptor(
  provider: CliAgentType,
  model: string | null,
  specPath: string,
): WorkerLaunchDescriptor {
  if (!isBuiltinAgentType(provider)) throw new Error(`remote workers run built-in providers only: ${provider}`);
  const cli = resolve(dirname(resolveRuntimeCliPath()), 'cli.cjs');
  if (!existsSync(cli)) throw new Error(`the OMC CLI of the remote worker's panel is missing: ${cli}`);
  const attestation = attestWorkerBinary('node', process.execPath);
  return validateWorkerLaunchDescriptor({
    schema_version: 1,
    provider,
    model,
    binary: process.execPath,
    args: [cli, ...REMOTE_ATTACH_ARGS, specPath],
    ...(attestation ? { binary_attestation: attestation } : {}),
  });
}

/**
 * Whether a persisted descriptor is the panel of this remote worker. The arguments after the OMC CLI path must be exactly the ones
 * buildRemoteLaunchDescriptor gives for the worker's remote.json. The paths of node and of the CLI are not compared: an update moves them.
 */
export function isRemoteLaunch(
  descriptor: WorkerLaunchDescriptor,
  teamName: string,
  workerName: string,
  leaderCwd: string,
): boolean {
  const panel = [...REMOTE_ATTACH_ARGS, remoteSpecPath(leaderCwd, teamName, workerName)];
  return descriptor.args.length === panel.length + 1 && panel.every((arg, index) => descriptor.args[index + 1] === arg);
}

function isRemoteLaunchSpec(value: unknown): value is RemoteLaunchSpec {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const spec = value as Record<string, unknown>;
  const strings = ['host', 'host_id', 'repo', 'team', 'worker', 'worker_id', 'agent', 'base_commit'];
  if (!strings.every((key) => typeof spec[key] === 'string')) return false;
  const workerId = spec.worker_id;
  if (typeof workerId !== 'string' || !REMOTE_WORKER_ID_PATTERN.test(workerId)) return false;
  if (![spec.model, spec.effort, spec.role].every((field) => field === null || typeof field === 'string')) return false;
  return ['initial_prompt', 'resume_session_id', 'expect_attempt_id']
    .every((key) => spec[key] === undefined || typeof spec[key] === 'string');
}

/** Reads the remote.json of a worker. A missing, unreadable or malformed file is a bad_spec error. */
export function readRemoteSpec(path: string): RemoteLaunchSpec {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new RemoteError('bad_spec', `the spec file cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRemoteLaunchSpec(value)) throw new RemoteError('bad_spec', 'the spec file does not hold a remote worker spec');
  return value;
}

/** Writes the remote.json of a worker atomically, readable by its owner only. A spec that is not valid is not written. */
export function writeRemoteSpec(path: string, spec: RemoteLaunchSpec): void {
  if (!isRemoteLaunchSpec(spec)) throw new RemoteError('bad_spec', 'the remote worker spec is not valid');
  mkdirSync(dirname(path), { recursive: true });
  writeJsonAtomic(path, spec);
}

export interface RemoteWorkerContext {
  teamName: string;
  cwd: string;
}

export interface RemoteFinalizeResult {
  outcome: 'removed' | 'kept' | 'missing';
  reason?: string;
  path?: string;
  warnings: string[];
}

const STOP_TIMEOUT_MS = 30_000;
const STATE_TIMEOUT_MS = 60_000;
const SYNC_TIMEOUT_MS = 60_000;
const CLEANUP_FAILED = 'worker_remote_cleanup_failed';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The registry host of a remote worker and the worker's id on that host. */
function remoteTarget(worker: WorkerInfo, cwd: string): { host: SshHost; workerId: string } {
  const remote = worker.remote;
  if (remote === undefined) throw new Error(`worker ${worker.name} is not a remote worker`);
  const host = loadSshHosts(cwd).find((entry) => entry.name === remote.host);
  if (host === undefined) throw new RemoteError('host_unknown', `no ssh host named ${remote.host} is in the registry`);
  return { host, workerId: remote.worker_id };
}

/** The error for a host that did not confirm a request. The host's own error code is kept when it sent one. */
function unconfirmed(host: SshHost, reply: TransferReply, request: string): RemoteError {
  if (reply.event === 'error' && typeof reply.code === 'string') {
    return new RemoteError(reply.code, `${host.name} refused ${request}: ${reply.code}`);
  }
  return new RemoteError('host_unconfirmed', `${host.name} did not confirm ${request}`);
}

/** The state of a worker on its host: how many runs it has had, and the head of its copy. */
async function workerHead(host: SshHost, workerId: string): Promise<{ run: number; head: string }> {
  const reply = await transfer(
    host,
    { op: 'worker_state', worker_id: workerId },
    { maxBytes: HOST_JSON_MAX_BYTES, timeoutMs: STATE_TIMEOUT_MS },
  );
  if (reply.event !== 'state') throw unconfirmed(host, reply, 'the state of the worker');
  return {
    run: typeof reply.run === 'number' ? reply.run : 0,
    head: typeof reply.head === 'string' ? reply.head : '',
  };
}

/**
 * Stops the agent of a remote worker on its host and keeps its copy there. Throws a RemoteError when the host does not confirm.
 * `missing` is set when the host has no worker of this grant.
 */
export async function parkRemoteWorker(worker: WorkerInfo, context: RemoteWorkerContext): Promise<{ missing: boolean }> {
  const { host, workerId } = remoteTarget(worker, context.cwd);
  const reply = await transfer(
    host,
    { op: 'worker_stop', worker_id: workerId, mode: 'keep' },
    { maxBytes: HOST_JSON_MAX_BYTES, timeoutMs: STOP_TIMEOUT_MS },
  );
  if (reply.event !== 'stopped') throw unconfirmed(host, reply, 'the stop of the worker');
  return { missing: reply.missing === true };
}

/**
 * Brings the work of a remote worker to the leader, then removes its copy on the host. The order is fixed: the agent stops first, so its
 * last commit, message and verdict come back too; then the host's branch is fetched; only then the copy is removed, and the leader's link
 * record goes with it. A copy the host keeps is a result with its path, not an error; its link record stays. Throws a RemoteError whose message
 * starts with worker_remote_cleanup_failed when the work could not be fetched, or when the host does not know the worker but the leader
 * still has a link record; nothing is removed then. The error's code is the code of the failure (worker_unknown_to_host for the last case),
 * and worker_remote_cleanup_failed for a failure without one.
 */
export async function finalizeRemoteWorker(worker: WorkerInfo, context: RemoteWorkerContext): Promise<RemoteFinalizeResult> {
  try {
    return await finalizeCopy(worker, context);
  } catch (error) {
    const code = error instanceof RemoteError ? error.code : CLEANUP_FAILED;
    // The verdicts that were not stored are named here too, so a failed cleanup does not hide them.
    const notes = verdictReasons(await readRemoteLink(context.teamName, worker.name, context.cwd))
      .map((reason) => `The verdict of ${worker.name} was not stored: ${reason}`);
    throw new RemoteError(code, [`${CLEANUP_FAILED}: ${messageOf(error)}`, ...notes].join('\n'));
  }
}

async function finalizeCopy(worker: WorkerInfo, context: RemoteWorkerContext): Promise<RemoteFinalizeResult> {
  const { host, workerId } = remoteTarget(worker, context.cwd);
  const warnings: string[] = [];
  const parked = await parkRemoteWorker(worker, context);
  if (parked.missing) {
    const record = await readRemoteLink(context.teamName, worker.name, context.cwd);
    // A removal requested before a lost reply: the host has no copy now, but the removal was never confirmed, so the leader says where
    // the fetched commits are and where a leftover copy may be. The refused verdicts are repeated, since their warnings were lost with the reply.
    if (record?.removal_requested === true) {
      for (const reason of verdictReasons(record)) warnings.push(`The verdict of ${worker.name} was not stored: ${reason}`);
      warnings.push(`Any commits fetched from ${host.name} are kept in refs/omc/remote/${workerId}.`);
      warnings.push(`The removal of ${worker.name} was not confirmed. Check remote-workers/${workerId} on ${host.name} for a leftover copy.`);
      await removeRemoteLink(context.teamName, worker.name, context.cwd);
      return { outcome: 'removed', warnings };
    }
    // A damaged record is a link too: only a missing file means the leader has none.
    if (await remoteLinkFileExists(context.teamName, worker.name, context.cwd)) {
      const unreadable = record === null
        ? ` The link record of ${worker.name} is unreadable: ${absPath(context.cwd, linkRecordPath(context.teamName, worker.name))}. Repair it or move it aside, then retry.`
        : '';
      throw new RemoteError(
        'worker_unknown_to_host',
        `${host.name} has no copy of ${worker.name} under the current grant, so its work was not checked there. It may be under the previous grant, in remote-workers/${workerId} on ${host.name}. Nothing was removed there.${unreadable}`,
      );
    }
    return { outcome: 'missing', warnings };
  }

  let state = await workerHead(host, workerId);
  // A worker that never ran has no run to sync: the sync would wait for a run that never starts.
  const synced = state.run > 0;
  if (synced) {
    // remote-bridge.ts reaches this module through api-interop and the runtime, so it is loaded when the sync runs.
    const { syncRemoteWorker } = await import('./remote-bridge.js');
    await syncRemoteWorker(remoteSpecPath(context.cwd, context.teamName, worker.name), {
      cwd: context.cwd,
      untilDrained: true,
      timeoutMs: SYNC_TIMEOUT_MS,
    });
    state = await workerHead(host, workerId);
  }

  let fetchedHead: string | undefined;
  if (state.head !== '') {
    // A copy prepared but never started holds only its base commit, which the leader has: nothing to fetch, and no link was written.
    const neverStarted = state.run === 0
      && state.head === readRemoteSpec(remoteSpecPath(context.cwd, context.teamName, worker.name)).base_commit;
    fetchedHead = neverStarted ? state.head : await fetchWorkerHead(worker, context, host, workerId, state.head, warnings);
  }
  // A verdict is reported even when the worker never ran: its link can hold one from an earlier run.
  const link = await readRemoteLink(context.teamName, worker.name, context.cwd);
  for (const reason of verdictReasons(link)) warnings.push(`The verdict of ${worker.name} was not stored: ${reason}`);
  // The mark is stored before the request, so a reply lost after the host removed the copy is known to the next cleanup.
  await setRemovalRequested(worker, context, true);
  const removal = await transfer(
    host,
    {
      op: 'worker_stop',
      worker_id: workerId,
      mode: 'remove',
      ...(fetchedHead === undefined ? {} : { fetched_head: fetchedHead }),
    },
    { maxBytes: HOST_JSON_MAX_BYTES, timeoutMs: STOP_TIMEOUT_MS },
  );
  // Any reply settles the request; only a lost one leaves the mark.
  await setRemovalRequested(worker, context, false);
  if (removal.event !== 'stopped') throw unconfirmed(host, removal, 'the removal of the worker');
  if (typeof removal.kept === 'string') {
    if (typeof removal.reason !== 'string') throw new RemoteError('bad_reply', 'the host kept a copy without a reason');
    return { outcome: 'kept', reason: removal.reason, path: removal.kept, warnings };
  }
  await removeRemoteLink(context.teamName, worker.name, context.cwd);
  return { outcome: 'removed', warnings };
}

/**
 * The reasons a verdict of the worker was not stored: the reason of every refused verdict and of every dropped verdict. Each pair of wire path
 * and reason is given once, and the path is named in front of the reason unless the reason already starts with it. The link's last error is
 * never a verdict reason: it also holds how the agent ended and the errors of the host.
 */
export function verdictReasons(link: RemoteLinkRecord | null): string[] {
  if (link === null) return [];
  const entries = [...(link.rejected_verdicts ?? []), ...(link.dropped_verdicts ?? [])];
  const seen = new Set<string>();
  const reasons: string[] = [];
  for (const { path, reason } of entries) {
    const key = JSON.stringify([path, reason]);
    if (seen.has(key)) continue;
    seen.add(key);
    reasons.push(reason.startsWith(path) ? reason : `${path}: ${reason}`);
  }
  return reasons;
}

/** The path of the leader's link record of a worker, relative to the leader's repository. */
function linkRecordPath(teamName: string, workerName: string): string {
  return `${TeamPaths.workerDir(teamName, workerName)}/remote-link.json`;
}

/** Removes the leader's link record of a worker once its copy on the host is gone. */
async function removeRemoteLink(teamName: string, workerName: string, cwd: string): Promise<void> {
  const path = linkRecordPath(teamName, workerName);
  await assertTeamStatePathSafe(cwd, path);
  await rm(absPath(cwd, path), { force: true });
}

/** Sets or clears the mark of a removal request in the leader's link record. Without a record there is nothing to mark. */
async function setRemovalRequested(worker: WorkerInfo, context: RemoteWorkerContext, requested: boolean): Promise<void> {
  const link = await readRemoteLink(context.teamName, worker.name, context.cwd);
  if (link === null) return;
  await writeRemoteLink(context.teamName, worker.name, context.cwd, { ...link, removal_requested: requested ? true : undefined });
}

/**
 * Fetches the head of the worker's copy into the leader and moves the worker branch to it. A failure that leaves the head unfetched, or
 * a branch switched on the host, throws. A rewritten history or a failed merge is a warning: the commits stay in refs/omc/remote/<worker_id>.
 */
async function fetchWorkerHead(
  worker: WorkerInfo,
  context: RemoteWorkerContext,
  host: SshHost,
  workerId: string,
  head: string,
  warnings: string[],
): Promise<string> {
  const link = await readRemoteLink(context.teamName, worker.name, context.cwd);
  if (link === null) throw new RemoteError('remote_link_missing', 'the leader has no link record of the worker');
  const worktree = worker.worktree_path;
  const branch = worker.worktree_branch;
  if (worktree === undefined || branch === undefined) throw new RemoteError('worktree_missing', 'the worker has no worktree in the leader');
  // The repository is the leader's: remote.json holds the path of the repository on the host.
  const result = await fetchRemoteBranch(
    {
      host,
      workerId,
      repo: context.cwd,
      worktree,
      branch,
      fetchedHead: link.fetched_head,
      saveFetchedHead: async (saved) => {
        // Read again: the bridge may have stored verdicts or a mark since the link was read above. Only fetched_head changes here.
        const current = await readRemoteLink(context.teamName, worker.name, context.cwd);
        if (current === null) throw new RemoteError('remote_link_missing', 'the leader has no link record of the worker');
        await writeRemoteLink(context.teamName, worker.name, context.cwd, { ...current, fetched_head: saved });
      },
    },
    head,
  );
  const error = result.error;
  if (error === undefined) return head;
  if (error.code === 'remote_result_not_fetched' || error.code === 'remote_branch_switched') {
    throw new RemoteError(error.code, error.message);
  }
  warnings.push(`The commits of ${worker.name} are kept in refs/omc/remote/${workerId}: ${error.message}`);
  return head;
}
