import { registerTeamCustomProviders } from '../config/loader.js';
import { withLaunchSettings } from './model-contract.js';
import { withProcessIdentityFileLock } from './process-identity-lock.js';
import { recoverDeadWorkerV2 } from './runtime-v2.js';
import { ensureRuntimeCheckpoints } from './runtime-checkpoint.js';
import { absPath } from './state-paths.js';
import { teamListTasks, teamReadConfig, teamReadTask, teamReopenFailedTask } from './team-ops.js';
import { isReplayedReopen } from './state/tasks.js';
import { isTaskBlockedAfterFailures, readTaskFailureRecord, resolveTaskFailureLimit } from './state/task-failures.js';
import { checkCurrentLaunchRestartable, stopWorkerProvider, teamMutationBlocker, updateWorkerLaunch } from './worker-restart.js';
import type { TeamCommandErrorContext } from './team-command-errors.js';
import type { RecoverDeadWorkerV2Error, RecoverDeadWorkerV2Result, TeamTaskFailureRecord, WorkerLaunchDescriptor } from './types.js';

export interface RetryTeamTaskInput {
  teamName: string;
  cwd: string;
  taskId: string;
  /** Worker that runs the retry. Without it, the task's owner runs it. */
  worker?: string;
  model?: string;
  reasoningEffort?: string;
  /** Reason that lets a task past its failure limit run again. */
  overrideReason?: string;
}

export type RetryTeamTaskResult =
  | { ok: true; taskId: string; worker: string; attempt: number; model: string | null }
  | { ok: false; error: string; context: TeamCommandErrorContext };

/** Codes that withLaunchSettings throws for a model or reasoning effort it refuses. */
const LAUNCH_SETTING_CODES = new Set(['invalid_model', 'invalid_effort', 'model_unsupported', 'effort_unsupported']);

function runsAsTeamWorker(): boolean {
  return (process.env.OMC_TEAM_WORKER ?? '').trim() !== '' || (process.env.OMX_TEAM_WORKER ?? '').trim() !== '';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The error code of a recovery that did not start the worker, or null when the worker runs. Only a failed result carries `error`. */
function recoveryStartError(result: RecoverDeadWorkerV2Result): RecoverDeadWorkerV2Error | null {
  return 'error' in result ? result.error : null;
}

/** Reasons of the failures that count toward the limit, oldest first. `count` is the number since the last override. */
function countedFailureReasons(record: TeamTaskFailureRecord): string[] {
  return record.failures.slice(Math.max(record.failures.length - record.count, 0)).map((failure) => failure.reason);
}

/** Lock that serializes the retries of one team. Only retryTeamTask takes it. */
export function taskRetryLockPath(cwd: string, teamName: string): string {
  return absPath(cwd, `.omc/state/team/${teamName}/.task-retry.lock`);
}

function refused(
  teamName: string,
  taskId: string,
  error: string,
  context: TeamCommandErrorContext = {},
): Extract<RetryTeamTaskResult, { ok: false }> {
  return { ok: false, error, context: { team: teamName, task: taskId, command: 'retry', ...context } };
}

/**
 * Runs a failed task again on the same task number, optionally on another model or reasoning effort. A remote worker
 * keeps its model and reasoning effort, so a retry of one refuses them.
 * The worker is stopped, the task is reopened, the launch is rewritten and the worker is started again.
 * The whole retry runs under one lock of the team, so a second retry is refused before anything is stopped.
 * A launch the host registry refuses is refused before the stop too, so the task stays failed and the worker keeps running.
 * A refusal before the stop leaves the worker running. From the stop on, the worker is started again on its current
 * launch when the retry is refused or fails, and a thrown error is handled the same way. A refusal after the reopen
 * reports retry_refused_after_reopen. A failed start reports worker_stopped_with_task, or retry_worker_not_started
 * once the new launch is written.
 */
export async function retryTeamTask(input: RetryTeamTaskInput): Promise<RetryTeamTaskResult> {
  if (runsAsTeamWorker()) return refused(input.teamName, input.taskId, 'leader_only');
  // Checked before the lock, which creates the team's directory: a misspelled team name must not leave one behind.
  if (!(await teamReadConfig(input.teamName, input.cwd))) return refused(input.teamName, input.taskId, 'team_not_found');
  try {
    // A zero wait: a retry that finds the team's retry lock taken is refused at once.
    return await withProcessIdentityFileLock(taskRetryLockPath(input.cwd, input.teamName), () => retryUnderLock(input), 0);
  } catch (error) {
    if (errorMessage(error) === 'process_identity_lock_timeout') {
      return refused(input.teamName, input.taskId, 'team_mutation_busy');
    }
    throw error;
  }
}

async function retryUnderLock(input: RetryTeamTaskInput): Promise<RetryTeamTaskResult> {
  const { teamName, cwd, taskId } = input;
  const fail = (error: string, context?: TeamCommandErrorContext) => refused(teamName, taskId, error, context);

  const config = await teamReadConfig(teamName, cwd);
  if (!config) return fail('team_not_found');
  const task = await teamReadTask(teamName, taskId, cwd).catch((error: unknown) => {
    // A task number outside the task id pattern names no task of the team.
    if (errorMessage(error).startsWith('invalid_task_id:')) return null;
    throw error;
  });
  if (!task) return fail('task_not_found');
  const workerName = input.worker ?? task.owner ?? '';
  if (!workerName) return fail('worker_required');
  const worker = config.workers.find((entry) => entry.name === workerName);
  if (!worker) return fail('worker_not_found', { worker: workerName });

  // A sleeping team keeps its workers stopped until it is woken, so the retry says so instead of a generic busy.
  if (config.sleep) return fail('team_asleep', { worker: workerName });
  const blocker = teamMutationBlocker(config);
  if (blocker) return fail(blocker, { worker: workerName });
  const otherTask = (await teamListTasks(teamName, cwd)).find((entry) => (
    entry.id !== taskId && entry.status === 'in_progress' && entry.owner === workerName
  ));
  if (otherTask) return fail('worker_busy', { worker: workerName, task: otherTask.id });

  // A retry that already started is replayed by the reopen below, so a repeated command does not record it twice.
  const record = readTaskFailureRecord(task);
  const limit = resolveTaskFailureLimit(config.task_failure_limit);
  if (task.status === 'failed') {
    if (isTaskBlockedAfterFailures(task, limit) && !input.overrideReason) {
      return fail('task_blocked_after_failures', {
        worker: workerName,
        count: record.count,
        failures: countedFailureReasons(record),
      });
    }
  } else if (!isReplayedReopen(task, workerName)) {
    return fail('task_not_failed', { worker: workerName, status: task.status });
  }

  // A remote worker's model and effort are part of its spec on the host, which a retry does not rewrite. Refused before any stop.
  if (worker.remote && (input.model !== undefined || input.reasoningEffort !== undefined)) {
    return fail('remote_launch_settings_fixed', { worker: workerName });
  }
  const descriptor = worker.launch_descriptor;
  if (!descriptor) return fail('launch_descriptor_unresolvable', { worker: workerName });
  // A team's own provider resolves only once its team.customProviders are registered.
  registerTeamCustomProviders(cwd);
  let launch: WorkerLaunchDescriptor;
  try {
    launch = withLaunchSettings(descriptor, { model: input.model, reasoningEffort: input.reasoningEffort });
  } catch (error) {
    const settingError = error as { code?: unknown; value?: unknown; provider?: unknown; allowed?: unknown };
    if (typeof settingError.code === 'string' && LAUNCH_SETTING_CODES.has(settingError.code)) {
      return fail(settingError.code, {
        worker: workerName,
        value: String(settingError.value ?? ''),
        provider: String(settingError.provider ?? ''),
        allowed: typeof settingError.allowed === 'string' ? settingError.allowed : undefined,
        reason: errorMessage(error),
      });
    }
    throw error;
  }

  const restartable = checkCurrentLaunchRestartable(teamName, cwd, config, worker);
  if (!restartable.ok) return fail(restartable.error, { worker: workerName });

  const stopped = await stopWorkerProvider(teamName, cwd, config, worker);
  if (!stopped.ok) return fail(stopped.error, { worker: workerName });

  // The worker is down from here until it starts again. A thrown error is handled by the stage it was thrown in:
  // before the reopen the task is still failed, after it the task is pending, and after the launch is written the
  // worker starts on the new launch.
  let stage: 'stopped' | 'reopened' | 'launch_written' = 'stopped';
  // The task the worker holds once it has claimed one meanwhile. Until then it is the retried task, which the worker owns.
  let heldTaskId = taskId;
  const succeeded = (): RetryTeamTaskResult => ({
    ok: true, taskId, worker: workerName, attempt: record.total + 1, model: launch.model,
  });

  /** Starts the stopped worker on its current launch. Returns the error code of a start that fails, or null when it runs. */
  const startAgain = async (): Promise<string | null> => {
    try {
      const restarted = await recoverDeadWorkerV2(teamName, cwd, { workerName, instanceId: config.instance_id });
      return recoveryStartError(restarted);
    } catch (error) {
      return errorMessage(error);
    }
  };

  /** Refuses before the reopen. The task stays as it was, and the worker is started again on its current launch first. */
  const refuseBeforeReopen = async (error: string, context: TeamCommandErrorContext = {}): Promise<RetryTeamTaskResult> => {
    const restartError = await startAgain();
    return restartError === null
      ? fail(error, { worker: workerName, ...context })
      : fail('worker_stopped_with_task', { worker: workerName, task: heldTaskId, code: restartError });
  };

  /** Refuses after the reopen. The task waits as pending, and the worker is started again on its previous launch. */
  const refuseAfterReopen = async (code: string): Promise<RetryTeamTaskResult> => {
    const restartError = await startAgain();
    return restartError === null
      ? fail('retry_refused_after_reopen', { worker: workerName, task: taskId, code })
      : fail('worker_stopped_with_task', { worker: workerName, task: heldTaskId, code: restartError });
  };

  try {
    // The worker may have claimed a task between the check and the stop. Every such task gets a checkpoint and a
    // recovery, including the retried one, which the failed record would then refuse as in progress.
    const claimedMeanwhile = (await teamListTasks(teamName, cwd)).filter((entry) => (
      entry.status === 'in_progress' && entry.owner === workerName
    ));
    if (claimedMeanwhile.length > 0) {
      heldTaskId = claimedMeanwhile[0].id;
      const checkpoints = await ensureRuntimeCheckpoints(teamName, workerName, cwd, 'worker_stopped');
      for (const checkpoint of checkpoints) {
        if (!checkpoint.ok) {
          return fail('worker_stopped_with_task', { worker: workerName, task: checkpoint.taskId, code: checkpoint.error });
        }
      }
      const recovered = await recoverDeadWorkerV2(teamName, cwd, { workerName, instanceId: config.instance_id });
      const recoveredError = recoveryStartError(recovered);
      if (recoveredError !== null) {
        return fail('worker_stopped_with_task', { worker: workerName, task: claimedMeanwhile[0].id, code: recoveredError });
      }
      const ownClaim = claimedMeanwhile.find((entry) => entry.id === taskId);
      if (ownClaim) return fail('task_not_failed', { worker: workerName, task: taskId, status: ownClaim.status });
      return fail('worker_busy', { worker: workerName, task: claimedMeanwhile[0].id });
    }

    const reopened = await teamReopenFailedTask(teamName, taskId, {
      worker: workerName,
      limit,
      overrideReason: input.overrideReason,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
    }, cwd);
    if (!reopened.ok) {
      if (reopened.error === 'task_blocked_after_failures') {
        const blocked = readTaskFailureRecord(reopened.task);
        return refuseBeforeReopen('task_blocked_after_failures', {
          count: blocked.count,
          failures: countedFailureReasons(blocked),
        });
      }
      const status = reopened.error === 'task_not_failed' ? (await teamReadTask(teamName, taskId, cwd))?.status : undefined;
      return refuseBeforeReopen(reopened.error, { status });
    }
    stage = 'reopened';

    const updated = await updateWorkerLaunch(teamName, cwd, workerName, {
      launch: { from: descriptor, to: launch },
      add_assigned_tasks: [taskId],
    });
    if (!updated.ok) return refuseAfterReopen(updated.error);
    stage = 'launch_written';

    const started = await recoverDeadWorkerV2(teamName, cwd, { workerName, instanceId: config.instance_id });
    const startedError = recoveryStartError(started);
    if (startedError !== null) {
      return fail('retry_worker_not_started', { worker: workerName, task: taskId, code: startedError });
    }
    return succeeded();
  } catch (error) {
    const code = errorMessage(error);
    if (stage === 'launch_written') {
      const restartError = await startAgain();
      return restartError === null
        ? succeeded()
        : fail('retry_worker_not_started', { worker: workerName, task: taskId, code: restartError });
    }
    return stage === 'reopened' ? refuseAfterReopen(code) : refuseBeforeReopen(code);
  }
}
