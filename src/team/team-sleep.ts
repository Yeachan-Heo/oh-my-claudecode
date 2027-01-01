import { migrateTeamConfigRevision, readRevisionedTeamConfig, saveTeamConfigAtRevision } from './monitor.js';
import { appendTeamEvent } from './events.js';
import { removeWorkerContainer } from './model-contract.js';
import { parkRemoteWorker } from './remote-launch.js';
import { ensureRuntimeCheckpoints } from './runtime-checkpoint.js';
import { configuredPaneOwnership, paneTreeFence } from './runtime-v2.js';
import { resolveRuntimeCliPath } from './runtime-owner-client.js';
import { paneTreesEnded, scaleFenceBlocksTeamMutations } from './scaling.js';
import { currentProcessStartIdentity, isProcessIdentityDead } from './team-owner-epoch.js';
import { describeTeamLeader } from './team-leader.js';
import { withTeamInstanceLifecycleLock } from './team-instance.js';
import { isTeamFromEarlierBoot } from './host-boot.js';
import { teamListTasks } from './team-ops.js';
import { withSleep } from './team-config-commit.js';
import { getOwnedWorkerLiveness, killOwnedWorkerPane, type WorkerPaneOwnership } from './tmux-session.js';
import { loadWorkerLaunchAttempt, observeWorkerLaunchProvider, retireAndCleanupCurrentWorkerLaunchAttempt, type WorkerLaunchAttempt } from './worker-launch-ack.js';
import { resolveWorkerConversation, type WorkerConversation } from './worker-conversation.js';
import { createSwallowedErrorLogger } from '../lib/swallowed-error.js';
import type { TeamConfig, TeamInstanceId, TeamSleepState, WorkerInfo, WorkerParked } from './types.js';

/** Retries of the final write after a lost revision race, on top of the first attempt. */
const SAVE_RETRIES = 5;
/** How long the owner's idle check may take before the sleep is refused as not idle. */
const CONFIRM_IDLE_TIMEOUT_MS = 8_000;
/** How long a remote worker's bridge may take to end on its own after its agent is parked on the host. */
const REMOTE_SYNC_END_TIMEOUT_MS = 60_000;
/** How often the launch provider of a remote worker is observed while its bridge ends. */
const REMOTE_SYNC_POLL_MS = 500;
const logEventFailure = createSwallowedErrorLogger('team.team-sleep sleepTeam appendTeamEvent failed');

export interface SleepTeamOptions {
  instanceId: TeamInstanceId;
  reason: 'user' | 'leader_gone';
  /** The leader the caller saw. Required for `leader_gone`: the sleep is refused unless that leader is gone. */
  expectedLeader?: { session_id: string; process: TeamConfig['leader_process'] };
  /** Read-only idle check run under the lifecycle lock; false, a throw or a timeout refuses the sleep. */
  confirmIdle?: (config: TeamConfig) => Promise<boolean>;
  /** Longest wait for a remote worker's sync to end after its agent is parked. Defaults to 60 seconds. */
  remoteSyncEndTimeoutMs?: number;
}

export interface SleepTeamResult {
  outcome: 'asleep' | 'partial' | 'refused';
  reason?: string;
  workers: Array<{ name: string; stopped: boolean; resumable: boolean }>;
}

type WorkerResult = SleepTeamResult['workers'][number];

/** A plan of one config write: either a refusal, or the config to write with what the caller needs back. */
type Planned<T> = { refused: string } | { config: TeamConfig; info: T };

/** One worker's stop: `park` is set only when this run stopped its pane and the parked record must be stored. */
interface WorkerStop {
  name: string;
  stopped: boolean;
  resumable: boolean;
  park: WorkerParked | null;
}

/**
 * Writes the config at the revision it was read at. A lost revision race reads the config again and plans the write on that
 * fresh copy, so a change another writer made is kept. The plan may refuse; a team that is gone is refused too.
 */
async function commitRevisioned<T>(
  teamName: string,
  cwd: string,
  plan: (config: TeamConfig) => Planned<T>,
): Promise<Planned<T>> {
  for (let attempt = 0; attempt <= SAVE_RETRIES; attempt++) {
    const current = (await readRevisionedTeamConfig(teamName, cwd)) ?? (await migrateTeamConfigRevision(teamName, cwd));
    if (!current) return { refused: 'team_not_active' };
    const planned = plan(current.config);
    if ('refused' in planned) return planned;
    const next: TeamConfig = { ...planned.config, state_revision: current.stateRevision + 1 };
    if (await saveTeamConfigAtRevision(next, current.stateRevision, cwd)) return { config: next, info: planned.info };
  }
  throw new Error('stale_state_revision');
}

/**
 * A recovery whose owner is alive, or a scale fence whose owner is alive: each one changes the workers, so the sleep waits for it.
 * A recovery or a scale fence whose owner is dead blocks nothing.
 */
function teamChangeInProgress(config: TeamConfig): boolean {
  const ownerDead = config.runtime_owner_epoch !== undefined && isProcessIdentityDead(config.runtime_owner_epoch);
  return (config.active_recovery !== undefined && !ownerDead)
    || scaleFenceBlocksTeamMutations(config);
}

function currentOwner(): TeamSleepState['owner'] {
  const processStartedAt = currentProcessStartIdentity();
  if (!processStartedAt) throw new Error('sleep_owner_identity_unavailable');
  return { pid: process.pid, process_started_at: processStartedAt };
}

/** The refusal for a leader that is not the one the caller saw, or that is still alive; undefined when the leader is gone. */
function leaderRefusal(config: TeamConfig, expected: SleepTeamOptions['expectedLeader']): string | undefined {
  if (!expected) return 'leader_unknown';
  if (config.leader_session_id !== expected.session_id) return 'leader_changed';
  const leader = expected.process;
  if (!leader) return 'leader_unknown';
  const recorded = config.leader_process;
  if (!recorded || recorded.pid !== leader.pid || recorded.start_identity !== leader.start_identity) return 'leader_changed';
  // The leader is judged by describeTeamLeader, as the hooks judge it.
  const state = describeTeamLeader(config).state;
  if (state === 'alive') return 'leader_alive';
  if (state === 'unknown') return 'leader_unknown';
  return undefined;
}

async function confirmIdleWithin(confirm: (config: TeamConfig) => Promise<boolean>, config: TeamConfig): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), CONFIRM_IDLE_TIMEOUT_MS);
  });
  try {
    const answer = Promise.resolve().then(() => confirm(config)).then((idle) => idle === true, () => false);
    return await Promise.race([answer, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The sleep state a refused idle check puts back. A taken-over phase is not restored: when a worker is already parked the team is
 * partly asleep, otherwise nothing was stopped and the team is awake.
 */
function restoredSleep(config: TeamConfig, previous: TeamSleepState | undefined, takenOver: boolean): TeamSleepState | undefined {
  if (!previous) return undefined;
  if (!takenOver) return previous;
  return config.workers.some((worker) => worker.parked) ? { ...previous, phase: 'partial' } : undefined;
}

export function conversationRecord(conversation: WorkerConversation | null): WorkerParked['conversation'] {
  return conversation
    ? { provider: conversation.provider, session_id: conversation.session_id, transcript_path: conversation.transcript_path }
    : null;
}

const sleepFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Parks a remote worker's agent on its host, then waits for its launch provider to end: the bridge ends once the host has drained the run.
 * The pane outlives the provider (it is a shell), so the pane is not the signal. False when the host does not confirm the park, when it
 * reports the agent as missing (nothing was stopped), or when the provider is still running at the deadline.
 */
async function parkRemoteWorkerAndWait(
  config: TeamConfig,
  worker: WorkerInfo,
  attempt: WorkerLaunchAttempt,
  cwd: string,
  timeoutMs: number,
): Promise<boolean> {
  let parked: { missing: boolean };
  try {
    parked = await parkRemoteWorker(worker, { teamName: config.name, cwd });
  } catch {
    return false;
  }
  if (parked.missing) return false;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await observeWorkerLaunchProvider(attempt, deadline) === 'dead') return true;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await sleepFor(Math.min(REMOTE_SYNC_POLL_MS, left));
  }
}

/**
 * Stops one worker's pane under the launch the worker recorded. Returns the parked record only with proof the provider is dead; any
 * doubt (missing ownership or launch, a failed checkpoint, a failed cleanup, a provider still alive or unknown) returns null and the
 * worker keeps its pane. The launch is read by its recorded identity, not as the current launch: a provider that has already exited
 * has no current launch left to read. A remote worker is parked on its host first, and its pane is stopped only after its bridge ended.
 */
async function stopWorkerPane(
  config: TeamConfig,
  instanceId: TeamInstanceId,
  worker: WorkerInfo,
  paneId: string,
  cwd: string,
  conversation: WorkerParked['conversation'],
  remoteSyncEndTimeoutMs: number,
): Promise<WorkerParked | null> {
  const provider = worker.launch_descriptor?.provider ?? worker.worker_cli;
  const ownership: WorkerPaneOwnership | null = configuredPaneOwnership(config, worker);
  if (!provider || !ownership || !worker.launch_attempt_id) return null;
  const attempt = await loadWorkerLaunchAttempt({
    cwd,
    teamName: config.name,
    workerName: worker.name,
    instanceId,
    paneId,
    provider,
    attemptId: worker.launch_attempt_id,
    runtimeCliPath: resolveRuntimeCliPath(),
  });
  if (!attempt) return null;
  const tasks = await teamListTasks(config.name, cwd);
  // A parked record keeps the interruption it was parked with; the tasks in progress now are not the ones it was parked with.
  const interrupted = worker.parked?.interrupted
    ?? tasks.some((task) => task.owner === worker.name && task.status === 'in_progress');
  const checkpoints = await ensureRuntimeCheckpoints(config.name, worker.name, cwd, 'worker_stopped');
  if (checkpoints.some((result) => !result.ok)) return null;
  if (worker.remote && !(await parkRemoteWorkerAndWait(config, worker, attempt, cwd, remoteSyncEndTimeoutMs))) return null;
  const fence = paneTreeFence(ownership);
  const cleaned = await retireAndCleanupCurrentWorkerLaunchAttempt(
    attempt,
    'team_sleep',
    async () => {
      // A descendant of the pane that is still running keeps the worker with its pane, whatever the pane itself shows.
      const terminations = await fence.terminate().catch(() => null);
      if (!terminations || !paneTreesEnded(terminations)) return false;
      await killOwnedWorkerPane(ownership).catch(() => undefined);
      return (await getOwnedWorkerLiveness(ownership).catch(() => 'unknown' as const)) === 'dead';
    },
    fence.read,
  ).catch(() => false);
  if (!cleaned) return null;
  // The pane kill stops only the runtime client, so the container goes too. A failed removal throws and leaves the worker unparked.
  if (worker.launch_descriptor) removeWorkerContainer(worker.launch_descriptor, config.name, worker.name, cwd);
  if (await observeWorkerLaunchProvider(attempt) !== 'dead') return null;
  return {
    pane_id: paneId,
    reason: 'sleep',
    interrupted,
    parked_at: new Date().toISOString(),
    conversation,
  };
}

async function stopWorker(
  config: TeamConfig,
  instanceId: TeamInstanceId,
  worker: WorkerInfo,
  cwd: string,
  remoteSyncEndTimeoutMs: number,
): Promise<WorkerStop> {
  // A parked worker without its pane is stopped already, unless its earlier cleanup is still pending.
  if (worker.parked && !worker.pane_id) {
    return { name: worker.name, stopped: !worker.parked.cleanup_pending, resumable: worker.parked.conversation !== null, park: null };
  }
  // The conversation a parked worker was parked with is kept; only a worker without one reads its conversation now. An ACP
  // worker has no provider conversation, so none is read for it.
  const conversation = worker.parked?.conversation
    ?? (worker.launch_descriptor?.transport === 'acp'
      ? null
      : conversationRecord(await resolveWorkerConversation(config, worker, cwd).catch(() => null)));
  const resumable = conversation !== null;
  // A worker that was never launched has neither a pane nor a launch attempt: nothing runs for it, so it is stopped already.
  if (!worker.pane_id && !worker.launch_attempt_id) return { name: worker.name, stopped: true, resumable, park: null };
  if (!worker.pane_id) return { name: worker.name, stopped: false, resumable, park: null };
  const park = await stopWorkerPane(config, instanceId, worker, worker.pane_id, cwd, conversation, remoteSyncEndTimeoutMs).catch(() => null);
  return { name: worker.name, stopped: park !== null, resumable, park };
}

/**
 * Puts the team to sleep: stops every worker's pane with proof of death, keeps tasks, reports and worktrees, and records the
 * outcome. Refusals change nothing in the config. The lifecycle lock is held only to check the team and mark it `stopping`; the
 * workers are stopped without it, and the final write is taken at the latest revision.
 */
export async function sleepTeam(teamName: string, cwd: string, options: SleepTeamOptions): Promise<SleepTeamResult> {
  const owner = currentOwner();
  const at = new Date().toISOString();
  const entered = await withTeamInstanceLifecycleLock(cwd, teamName, async () => {
    const planned = await commitRevisioned(teamName, cwd, (config): Planned<{ previous: TeamSleepState | undefined; takenOver: boolean }> => {
      if (config.instance_id !== options.instanceId) return { refused: 'instance_mismatch' };
      if ((config.lifecycle_state ?? 'active') !== 'active') return { refused: 'team_not_active' };
      if (teamChangeInProgress(config)) return { refused: 'team_mutation_busy' };
      const previous = config.sleep;
      if (previous?.phase === 'asleep') return { refused: 'already_asleep' };
      // A stopping or waking phase of a dead owner is taken over. A live owner's phase is a mutation in progress.
      let takenOver = false;
      if (previous && (previous.phase === 'stopping' || previous.phase === 'waking')) {
        if (!isProcessIdentityDead(previous.owner)) return { refused: 'team_mutation_busy' };
        takenOver = true;
      }
      if (isTeamFromEarlierBoot(config)) return { refused: 'earlier_boot' };
      if (options.reason === 'leader_gone') {
        const refusal = leaderRefusal(config, options.expectedLeader);
        if (refusal) return { refused: refusal };
      }
      return {
        config: { ...config, sleep: { phase: 'stopping', reason: options.reason, owner, requested_at: at, updated_at: at } },
        info: { previous, takenOver },
      };
    });
    if ('refused' in planned) return planned;
    const { previous, takenOver } = planned.info;
    if (options.confirmIdle && !(await confirmIdleWithin(options.confirmIdle, planned.config))) {
      const restored = await commitRevisioned(teamName, cwd, (config): Planned<undefined> => ({
        config: withSleep(config, restoredSleep(config, previous, takenOver)),
        info: undefined,
      }));
      if ('refused' in restored) throw new Error(restored.refused);
      return { refused: 'not_idle' };
    }
    return { config: planned.config };
  });
  if ('refused' in entered) return { outcome: 'refused', reason: entered.refused, workers: [] };

  const remoteSyncEndTimeoutMs = options.remoteSyncEndTimeoutMs ?? REMOTE_SYNC_END_TIMEOUT_MS;
  const stops = await Promise.all(
    entered.config.workers.map((worker) => stopWorker(entered.config, options.instanceId, worker, cwd, remoteSyncEndTimeoutMs)),
  );
  const stopsByName = new Map(stops.map((stop) => [stop.name, stop]));

  const committed = await commitRevisioned(teamName, cwd, (config): Planned<WorkerResult[]> => {
    const marked = new Set<string>();
    const workers = config.workers.map((worker): WorkerInfo => {
      const stop = stopsByName.get(worker.name);
      // A pane that changed since it was stopped is not the one that was stopped: the worker keeps its own record.
      if (!stop?.park || worker.pane_id !== stop.park.pane_id) return worker;
      marked.add(worker.name);
      const parked: WorkerInfo = { ...worker, parked: stop.park };
      delete parked.pane_id;
      return parked;
    });
    const results: WorkerResult[] = stops.map((stop) => ({
      name: stop.name,
      stopped: stop.park ? marked.has(stop.name) : stop.stopped,
      resumable: stop.resumable,
    }));
    const allStopped = results.every((result) => result.stopped);
    return {
      config: {
        ...config,
        workers,
        sleep: {
          phase: allStopped ? 'asleep' : 'partial',
          reason: options.reason,
          owner,
          requested_at: config.sleep?.requested_at ?? at,
          updated_at: new Date().toISOString(),
        },
      },
      info: results,
    };
  });
  if ('refused' in committed) throw new Error(committed.refused);
  const allStopped = committed.info.every((result) => result.stopped);
  const outcome = allStopped ? 'asleep' : 'partial';
  // The event is recorded after the final write and never changes the result: a failed write is only logged.
  await appendTeamEvent(teamName, {
    type: 'team_sleep',
    worker: 'leader-fixed',
    reason: `${outcome}:${options.reason}`,
  }, cwd).catch(logEventFailure);
  return { outcome, workers: committed.info };
}
