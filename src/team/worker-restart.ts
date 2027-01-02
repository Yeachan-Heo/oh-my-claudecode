import type { CliHome } from '../shared/types.js';
import { RemoteError } from '../../scripts/lib/remote-runs.mjs';
import { containerRuntimeOfBinary } from './container-launch.js';
import { assertHostRecordedLaunch, recordContainerLaunch } from './container-launch-record.js';
import { removeWorkerContainer } from './model-contract.js';
import { readRevisionedTeamConfig, saveTeamConfigAtRevision } from './monitor.js';
import { isRemoteLaunch, parkRemoteWorker } from './remote-launch.js';
import { resolveRuntimeCliPath } from './runtime-owner-client.js';
import { scaleFenceBlocksTeamMutations } from './scaling.js';
import type { TeamConfig, WorkerInfo, WorkerLaunchDescriptor } from './types.js';
import { withTeamInstanceLifecycleLock } from './team-instance.js';
import { isProcessIdentityDead } from './team-owner-epoch.js';
import {
  loadWorkerLaunchAttempt,
  observeWorkerLaunchProvider,
  terminateWorkerLaunchProvider,
  withWorkerLaunchAttemptFence,
  type WorkerLaunchAttempt,
} from './worker-launch-ack.js';
import type { ProviderLivenessWorker } from './worker-provider-liveness.js';

export type TeamMutationBlock = 'team_mutation_busy' | 'team_shutting_down';

export type WorkerRestartError =
  | TeamMutationBlock
  | 'team_not_found'
  | 'worker_not_found'
  | 'worker_liveness_unknown'
  | 'worker_stop_unverified'
  | `worker_remote_stop_unverified:${string}`
  | 'launch_descriptor_unresolvable'
  | 'stale_state_revision'
  | 'config_commit_failed';

export type WorkerRestartResult = { ok: true } | { ok: false; error: WorkerRestartError };

/** The only worker fields a restart may change. */
export type WorkerLaunchChange = Partial<{
  cli_home: CliHome;
  /** Task ids added to the assigned tasks that the config holds under the lock. */
  add_assigned_tasks: string[];
}> & {
  /** The new launch, and the launch it replaces as the caller read it (undefined when the worker had none). */
  launch?: { from: WorkerInfo['launch_descriptor']; to: WorkerLaunchDescriptor };
};

const STOP_VERIFY_TIMEOUT_MS = 10_000;
const STOP_VERIFY_INTERVAL_MS = 200;
const UPDATE_LAUNCH_ATTEMPTS = 3;

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Reports why a team config forbids changing a worker's provider or launch record.
 * A recovery record blocks while present. A scale-down blocks while its owner process is alive or unknown, and a scale-up blocks
 * only while it is not committed and its owner process is alive or unknown. A sleep blocks in every phase, because the sleep owns
 * the workers' providers until the team wakes.
 */
export function teamMutationBlocker(config: TeamConfig): TeamMutationBlock | null {
  const scaleDown = config.active_scale_down;
  const busy = Boolean(config.active_recovery)
    || (scaleDown !== undefined && !isProcessIdentityDead(scaleDown))
    || scaleFenceBlocksTeamMutations(config)
    || config.sleep !== undefined;
  if (busy) return 'team_mutation_busy';
  if (config.lifecycle_state === 'shutting_down' || config.lifecycle_state === 'stopped') {
    return 'team_shutting_down';
  }
  return null;
}

async function loadWorkerAttempt(
  teamName: string,
  cwd: string,
  instanceId: string | undefined,
  worker: ProviderLivenessWorker,
): Promise<WorkerLaunchAttempt | null> {
  const provider = worker.launch_descriptor?.provider ?? worker.worker_cli;
  if (!instanceId || !worker.pane_id || !worker.launch_attempt_id || !provider) return null;
  try {
    return await loadWorkerLaunchAttempt({
      cwd,
      teamName,
      instanceId,
      workerName: worker.name,
      paneId: worker.pane_id,
      provider,
      attemptId: worker.launch_attempt_id,
      runtimeCliPath: resolveRuntimeCliPath(),
    });
  } catch {
    return null;
  }
}

/**
 * Removes the worker's container when its launch descriptor names a container runtime.
 * A container that is already gone counts as removed; see removeWorkerContainer.
 */
function removeWorkerContainerIfAny(teamName: string, leaderCwd: string, worker: ProviderLivenessWorker): void {
  const descriptor = worker.launch_descriptor;
  if (descriptor && containerRuntimeOfBinary(descriptor.binary)) {
    removeWorkerContainer(descriptor, teamName, worker.name, leaderCwd);
  }
}

/** The stop of a remote worker that its host did not confirm. The cause follows the colon: the host's error code, or `worker_missing`. */
function remoteStopUnverified(cause: string): WorkerRestartError {
  return `worker_remote_stop_unverified:${cause}`;
}

async function waitForProviderDeath(attempt: WorkerLaunchAttempt): Promise<boolean> {
  const deadlineAt = Date.now() + STOP_VERIFY_TIMEOUT_MS;
  for (;;) {
    if (await observeWorkerLaunchProvider(attempt, deadlineAt) === 'dead') return true;
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) return false;
    await delay(Math.min(STOP_VERIFY_INTERVAL_MS, remaining));
  }
}

/**
 * Stops the provider of one worker and returns only once its launch receipt proves it dead.
 * A remote worker's agent runs on its host, so the host stops it before the panel is killed; a host that does not
 * confirm that, or reports the worker missing, leaves the panel running.
 * Refuses while the team is busy or shutting down, and when the provider state is unknown.
 */
export async function stopWorkerProvider(
  teamName: string,
  cwd: string,
  config: TeamConfig,
  worker: WorkerInfo,
): Promise<WorkerRestartResult> {
  const fresh = await readRevisionedTeamConfig(teamName, cwd);
  if (!fresh) return { ok: false, error: 'team_not_found' };
  const blocker = teamMutationBlocker(fresh.config);
  if (blocker) return { ok: false, error: blocker };

  const attempt = await loadWorkerAttempt(teamName, cwd, config.instance_id, worker);
  if (!attempt) return { ok: false, error: 'worker_liveness_unknown' };
  const liveness = await observeWorkerLaunchProvider(attempt);
  if (liveness !== 'alive' && liveness !== 'dead') return { ok: false, error: 'worker_liveness_unknown' };

  // Parked only once the panel state is known: an unknown state leaves the host untouched.
  if (worker.remote) {
    let parked: { missing: boolean };
    try {
      parked = await parkRemoteWorker(worker, { teamName, cwd: config.leader_cwd ?? cwd });
    } catch (error) {
      return { ok: false, error: remoteStopUnverified(error instanceof RemoteError ? error.code : 'host_error') };
    }
    if (parked.missing) return { ok: false, error: remoteStopUnverified('worker_missing') };
  }

  if (liveness === 'dead') {
    // A dead runtime client does not prove that its container stopped, so the container is removed here too.
    try {
      removeWorkerContainerIfAny(teamName, config.leader_cwd ?? cwd, worker);
    } catch {
      return { ok: false, error: 'worker_stop_unverified' };
    }
    return { ok: true };
  }

  // A refused fence or an unverified termination is left to the death check below.
  try {
    await withWorkerLaunchAttemptFence(attempt, () => terminateWorkerLaunchProvider(attempt));
    removeWorkerContainerIfAny(teamName, config.leader_cwd ?? cwd, worker);
  } catch {
    return { ok: false, error: 'worker_stop_unverified' };
  }
  return await waitForProviderDeath(attempt)
    ? { ok: true }
    : { ok: false, error: 'worker_stop_unverified' };
}

/** Whether a start of the worker from this descriptor passes the host registry, which is the check a start runs. */
function registryAccepts(
  teamName: string,
  workerName: string,
  leaderCwd: string,
  isRemote: boolean,
  descriptor: WorkerLaunchDescriptor,
): boolean {
  // The panel of a remote worker has no container launch record. Its recovery accepts it by its spec path, and so does this check.
  // Only a remote worker may have such a panel: a local or container worker with the same arguments is checked like any other launch.
  if (isRemote && isRemoteLaunch(descriptor, teamName, workerName, leaderCwd)) return true;
  try {
    assertHostRecordedLaunch(descriptor, teamName, workerName, leaderCwd);
    return true;
  } catch {
    return false;
  }
}

/** Whether two launches are the same descriptor. Two missing launches are the same. */
function sameLaunch(a: WorkerLaunchDescriptor | undefined, b: WorkerLaunchDescriptor | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Checks, without writing, that the host registry accepts the worker's current launch: the check a restart of that launch runs.
 * A caller that reopens a task before it restarts the worker runs this first, so a refused launch leaves the task as it was.
 * The registry is read at the team's leader directory, the one its records are written to.
 */
export function checkCurrentLaunchRestartable(
  teamName: string,
  cwd: string,
  config: TeamConfig,
  worker: WorkerInfo,
): WorkerRestartResult {
  const descriptor = worker.launch_descriptor;
  if (descriptor && !registryAccepts(teamName, worker.name, config.leader_cwd ?? cwd, worker.remote !== undefined, descriptor)) {
    return { ok: false, error: 'launch_descriptor_unresolvable' };
  }
  return { ok: true };
}

/**
 * Writes the launch and the assigned tasks of one worker under the config revision check, retrying a stale revision.
 * The config and the registry are read under the lock in every attempt. A launch change is refused before anything is recorded
 * or written: with stale_state_revision when the config no longer holds the launch the caller read, and with
 * launch_descriptor_unresolvable when the registry does not accept that launch. A container change is recorded before each config
 * write: next to the current launch, or alone when the worker has none. So a failed or refused config write leaves the current
 * launch accepted. After the config write lands, the change is recorded alone, which drops the replaced launch from the registry.
 * A failure of that last record leaves the result ok: the record before the config write already accepts the change.
 * Assigned tasks are added to the list the config holds in that attempt, so a write made since the caller read is kept.
 */
async function commitWorkerLaunch(
  teamName: string,
  cwd: string,
  workerName: string,
  change: WorkerLaunchChange,
): Promise<WorkerRestartResult> {
  const launched = change.launch?.to;
  const containerChange = launched && containerRuntimeOfBinary(launched.binary) !== undefined ? launched : undefined;
  for (let attempt = 0; attempt < UPDATE_LAUNCH_ATTEMPTS; attempt += 1) {
    const current = await readRevisionedTeamConfig(teamName, cwd);
    if (!current) return { ok: false, error: 'team_not_found' };
    const blocker = teamMutationBlocker(current.config);
    if (blocker) return { ok: false, error: blocker };
    const existing = current.config.workers.find(w => w.name === workerName);
    if (!existing) return { ok: false, error: 'worker_not_found' };
    const leaderCwd = current.config.leader_cwd ?? cwd;

    const oldDescriptor = existing.launch_descriptor;
    if (change.launch) {
      if (!sameLaunch(oldDescriptor, change.launch.from)) return { ok: false, error: 'stale_state_revision' };
      const restartable = checkCurrentLaunchRestartable(teamName, cwd, current.config, existing);
      if (!restartable.ok) return restartable;
    }
    if (containerChange) {
      try {
        if (oldDescriptor === undefined) {
          recordContainerLaunch(leaderCwd, teamName, workerName, containerChange);
        } else {
          recordContainerLaunch(leaderCwd, teamName, workerName, containerChange, oldDescriptor);
        }
      } catch {
        return { ok: false, error: 'launch_descriptor_unresolvable' };
      }
    }

    const assignedTasks = change.add_assigned_tasks
      ? [...new Set([...change.add_assigned_tasks, ...existing.assigned_tasks])]
      : undefined;
    const worker: WorkerInfo = {
      ...existing,
      ...(launched ? { launch_descriptor: launched } : {}),
      ...(change.cli_home ? { cli_home: change.cli_home } : {}),
      ...(assignedTasks ? { assigned_tasks: assignedTasks } : {}),
    };
    const next: TeamConfig = {
      ...current.config,
      workers: current.config.workers.map(w => (w.name === workerName ? worker : w)),
      state_revision: current.stateRevision + 1,
    };
    let saved: boolean;
    try {
      saved = await saveTeamConfigAtRevision(next, current.stateRevision, cwd);
    } catch {
      return { ok: false, error: 'config_commit_failed' };
    }
    if (!saved) continue;

    if (containerChange) {
      try {
        recordContainerLaunch(leaderCwd, teamName, workerName, containerChange);
      } catch {
        // The config holds the change, and the record before the config write already accepts it.
      }
    }
    return { ok: true };
  }
  return { ok: false, error: 'stale_state_revision' };
}

/**
 * Changes the launch and the assigned tasks of one worker under the team lifecycle lock. Lock timeouts propagate to the caller.
 */
export async function updateWorkerLaunch(
  teamName: string,
  cwd: string,
  workerName: string,
  change: WorkerLaunchChange,
): Promise<WorkerRestartResult> {
  return await withTeamInstanceLifecycleLock(cwd, teamName, () => commitWorkerLaunch(teamName, cwd, workerName, change));
}
