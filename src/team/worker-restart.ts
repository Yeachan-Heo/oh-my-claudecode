import type { CliHome } from '../shared/types.js';
import { containerRuntimeOfBinary } from './container-launch.js';
import { assertHostRecordedLaunch, recordContainerLaunch } from './container-launch-record.js';
import { removeWorkerContainer } from './model-contract.js';
import { readRevisionedTeamConfig, saveTeamConfigAtRevision } from './monitor.js';
import { isRemoteLaunch, parkRemoteWorker } from './remote-launch.js';
import { resolveRuntimeCliPath } from './runtime-owner-client.js';
import type { TeamConfig, WorkerInfo, WorkerLaunchDescriptor } from './types.js';
import { withTeamInstanceLifecycleLock } from './team-instance.js';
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
  | 'launch_descriptor_unresolvable'
  | 'stale_state_revision'
  | 'config_commit_failed';

export type WorkerRestartResult = { ok: true } | { ok: false; error: WorkerRestartError };

/** The only worker fields a restart may replace. */
export type WorkerLaunchChange = Partial<{
  launch_descriptor: WorkerInfo['launch_descriptor'];
  cli_home: CliHome;
  assigned_tasks: string[];
}>;

const STOP_VERIFY_TIMEOUT_MS = 10_000;
const STOP_VERIFY_INTERVAL_MS = 200;
const UPDATE_LAUNCH_ATTEMPTS = 3;

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Reports why a team config forbids changing a worker's provider or launch record.
 * A recovery or scale-down record blocks while present; a scale-up blocks unless it is committed;
 * a sleep blocks in every phase, because the sleep owns the workers' providers until the team wakes.
 */
export function teamMutationBlocker(config: TeamConfig): TeamMutationBlock | null {
  const busy = Boolean(config.active_recovery)
    || Boolean(config.active_scale_down)
    || (config.active_scale_up !== undefined && config.active_scale_up.phase !== 'committed')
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
    try {
      const parked = await parkRemoteWorker(worker, { teamName, cwd: config.leader_cwd ?? cwd });
      if (parked.missing) return { ok: false, error: 'worker_stop_unverified' };
    } catch {
      return { ok: false, error: 'worker_stop_unverified' };
    }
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
  descriptor: WorkerLaunchDescriptor,
): boolean {
  // The panel of a remote worker has no container launch record. Its recovery accepts it by its spec path, and so does this check.
  if (isRemoteLaunch(descriptor, teamName, workerName, leaderCwd)) return true;
  try {
    assertHostRecordedLaunch(descriptor, teamName, workerName, leaderCwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes the launch fields of one worker under the config revision check, retrying a stale revision.
 * A launch change is refused when the worker has a current launch that the registry does not accept and the registry does not
 * accept the change either. A container change is recorded before each config write: next to the current launch when the
 * registry accepts it, or alone when the worker has no current launch. So a failed or refused config write leaves the
 * current launch accepted. The config write is the only write that changes the config. After it lands, the change is recorded
 * alone, which drops the replaced launch from the registry. A failure of that last record leaves the result ok: the record
 * before the config write already accepts the change.
 */
async function commitWorkerLaunch(
  teamName: string,
  cwd: string,
  workerName: string,
  change: WorkerLaunchChange,
): Promise<WorkerRestartResult> {
  const launched = change.launch_descriptor;
  const containerChange = launched && containerRuntimeOfBinary(launched.binary) !== undefined ? launched : undefined;
  for (let attempt = 0; attempt < UPDATE_LAUNCH_ATTEMPTS; attempt += 1) {
    const current = await readRevisionedTeamConfig(teamName, cwd);
    if (!current) return { ok: false, error: 'team_not_found' };
    const blocker = teamMutationBlocker(current.config);
    if (blocker) return { ok: false, error: blocker };
    const existing = current.config.workers.find(w => w.name === workerName);
    if (!existing) return { ok: false, error: 'worker_not_found' };
    const leaderCwd = current.config.leader_cwd ?? cwd;

    // The config is writable from inside a container, so a launch change is checked against the config read in this attempt.
    const oldDescriptor = existing.launch_descriptor;
    let currentAccepted = false;
    if (launched && oldDescriptor) {
      currentAccepted = registryAccepts(teamName, workerName, leaderCwd, oldDescriptor);
      if (!currentAccepted && !registryAccepts(teamName, workerName, leaderCwd, launched)) {
        return { ok: false, error: 'launch_descriptor_unresolvable' };
      }
    }
    if (containerChange) {
      try {
        if (oldDescriptor === undefined) {
          recordContainerLaunch(leaderCwd, teamName, workerName, containerChange);
        } else if (currentAccepted) {
          recordContainerLaunch(leaderCwd, teamName, workerName, containerChange, oldDescriptor);
        }
      } catch {
        return { ok: false, error: 'launch_descriptor_unresolvable' };
      }
    }

    const worker: WorkerInfo = {
      ...existing,
      ...(launched ? { launch_descriptor: launched } : {}),
      ...(change.cli_home ? { cli_home: change.cli_home } : {}),
      ...(change.assigned_tasks ? { assigned_tasks: change.assigned_tasks } : {}),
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
 * Replaces the launch fields of one worker under the team lifecycle lock. Lock timeouts propagate to the caller.
 */
export async function updateWorkerLaunch(
  teamName: string,
  cwd: string,
  workerName: string,
  change: WorkerLaunchChange,
): Promise<WorkerRestartResult> {
  return await withTeamInstanceLifecycleLock(cwd, teamName, () => commitWorkerLaunch(teamName, cwd, workerName, change));
}
