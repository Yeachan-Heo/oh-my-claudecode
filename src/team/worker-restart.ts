import type { CliHome } from '../shared/types.js';
import { containerRuntimeOfBinary } from './container-launch.js';
import { assertHostRecordedLaunch, recordContainerLaunch } from './container-launch-record.js';
import { removeWorkerContainer } from './model-contract.js';
import { readRevisionedTeamConfig, saveTeamConfigAtRevision } from './monitor.js';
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
 * A recovery or scale-down record blocks while present; a scale-up blocks unless it is committed.
 */
export function teamMutationBlocker(config: TeamConfig): TeamMutationBlock | null {
  const busy = Boolean(config.active_recovery)
    || Boolean(config.active_scale_down)
    || (config.active_scale_up !== undefined && config.active_scale_up.phase !== 'committed');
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
 * Refuses while the team is busy or shutting down, and when the provider state is unknown.
 */
export async function stopWorkerProvider(
  teamName: string,
  cwd: string,
  config: TeamConfig,
  worker: ProviderLivenessWorker,
): Promise<WorkerRestartResult> {
  const fresh = await readRevisionedTeamConfig(teamName, cwd);
  if (!fresh) return { ok: false, error: 'team_not_found' };
  const blocker = teamMutationBlocker(fresh.config);
  if (blocker) return { ok: false, error: blocker };

  const attempt = await loadWorkerAttempt(teamName, cwd, config.instance_id, worker);
  if (!attempt) return { ok: false, error: 'worker_liveness_unknown' };
  const liveness = await observeWorkerLaunchProvider(attempt);
  if (liveness === 'dead') {
    // A dead runtime client does not prove that its container stopped, so the container is removed here too.
    try {
      removeWorkerContainerIfAny(teamName, config.leader_cwd ?? cwd, worker);
    } catch {
      return { ok: false, error: 'worker_stop_unverified' };
    }
    return { ok: true };
  }
  if (liveness !== 'alive') return { ok: false, error: 'worker_liveness_unknown' };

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

/** What one updateWorkerLaunch call has checked and written in the launch registry. */
interface LaunchRegistryState {
  leaderCwd: string;
  /** The old descriptor that the registry accepted in this call. A failed call writes it back. */
  verified: WorkerLaunchDescriptor | undefined;
  /** Whether this call has written the registry. Once written, the registry can disagree with the config until restored. */
  written: boolean;
}

function sameLaunch(a: WorkerLaunchDescriptor, b: WorkerLaunchDescriptor): boolean {
  // The registry records binary and args only, so these are the fields that decide whether a launch is the same one.
  return a.binary === b.binary && a.args.length === b.args.length && a.args.every((arg, i) => arg === b.args[i]);
}

/** Whether a start of the worker from this descriptor passes the host registry, which is the check a start runs. */
function registryAccepts(
  teamName: string,
  workerName: string,
  leaderCwd: string,
  descriptor: WorkerLaunchDescriptor,
): boolean {
  try {
    assertHostRecordedLaunch(descriptor, teamName, workerName, leaderCwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes back the old descriptor that this call verified, so the registry matches the config after a failed call.
 * A host descriptor is verified only when a start without a record passes, so recording it keeps that start working
 * and records nothing the host did not accept. An unverified old descriptor is not written back.
 * Its own failure is dropped, so the original result of the update is the one reported.
 */
function restoreRegistry(state: LaunchRegistryState, teamName: string, workerName: string): void {
  if (!state.written || !state.verified) return;
  try {
    recordContainerLaunch(state.leaderCwd, teamName, workerName, state.verified);
  } catch {
    // The original result stays the reported one.
  }
}

async function commitWorkerLaunch(
  teamName: string,
  cwd: string,
  workerName: string,
  change: WorkerLaunchChange,
  state: LaunchRegistryState,
): Promise<WorkerRestartResult> {
  for (let attempt = 0; attempt < UPDATE_LAUNCH_ATTEMPTS; attempt += 1) {
    const current = await readRevisionedTeamConfig(teamName, cwd);
    if (!current) return { ok: false, error: 'team_not_found' };
    const blocker = teamMutationBlocker(current.config);
    if (blocker) return { ok: false, error: blocker };
    const existing = current.config.workers.find(w => w.name === workerName);
    if (!existing) return { ok: false, error: 'worker_not_found' };
    const leaderCwd = current.config.leader_cwd ?? cwd;
    state.leaderCwd = leaderCwd;

    // The config is writable from inside a container, so the old descriptor is checked before the first registry write.
    // A later attempt of this call keeps the check for an identical descriptor and checks any other one again.
    const launched = change.launch_descriptor;
    const oldDescriptor = existing.launch_descriptor;
    if (oldDescriptor && !(state.verified && sameLaunch(oldDescriptor, state.verified))) {
      if (registryAccepts(teamName, workerName, leaderCwd, oldDescriptor)) {
        state.verified = oldDescriptor;
      } else if (containerRuntimeOfBinary(oldDescriptor.binary)) {
        // A crashed earlier call may have recorded this change and stopped before the config write. The registry then holds
        // the change, which a retry with the same change may commit. Nothing about the old descriptor is verified then, so
        // nothing is written back on failure.
        const crashedCall = !state.written
          && launched !== undefined
          && containerRuntimeOfBinary(launched.binary) !== undefined
          && registryAccepts(teamName, workerName, leaderCwd, launched);
        if (!crashedCall) return { ok: false, error: 'launch_descriptor_unresolvable' };
      }
    }

    const worker: WorkerInfo = {
      ...existing,
      ...(change.launch_descriptor ? { launch_descriptor: change.launch_descriptor } : {}),
      ...(change.cli_home ? { cli_home: change.cli_home } : {}),
      ...(change.assigned_tasks ? { assigned_tasks: change.assigned_tasks } : {}),
    };
    if (launched && containerRuntimeOfBinary(launched.binary)) {
      state.written = true;
      recordContainerLaunch(leaderCwd, teamName, workerName, launched);
    }

    const next: TeamConfig = {
      ...current.config,
      workers: current.config.workers.map(w => (w.name === workerName ? worker : w)),
      state_revision: current.stateRevision + 1,
    };
    try {
      if (await saveTeamConfigAtRevision(next, current.stateRevision, cwd)) return { ok: true };
    } catch {
      return { ok: false, error: 'config_commit_failed' };
    }
  }
  return { ok: false, error: 'stale_state_revision' };
}

/**
 * Replaces the launch fields of one worker under the team lifecycle lock and the config revision check.
 * The old descriptor must pass the host registry before the first registry write, or nothing is written. A new container
 * launch is recorded before the config, because a host start refuses an unrecorded container launch. When the update
 * fails after that write, the registry is written back to the verified old descriptor, so it matches the config again.
 * Lock timeouts propagate to the caller.
 */
export async function updateWorkerLaunch(
  teamName: string,
  cwd: string,
  workerName: string,
  change: WorkerLaunchChange,
): Promise<WorkerRestartResult> {
  return await withTeamInstanceLifecycleLock(cwd, teamName, async (): Promise<WorkerRestartResult> => {
    const state: LaunchRegistryState = { leaderCwd: cwd, verified: undefined, written: false };
    let result: WorkerRestartResult;
    try {
      result = await commitWorkerLaunch(teamName, cwd, workerName, change, state);
    } catch (error) {
      restoreRegistry(state, teamName, workerName);
      throw error;
    }
    if (!result.ok) restoreRegistry(state, teamName, workerName);
    return result;
  });
}
