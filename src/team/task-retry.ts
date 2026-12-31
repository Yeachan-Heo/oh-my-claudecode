import { withLaunchSettings } from './model-contract.js';
import { recoverDeadWorkerV2 } from './runtime-v2.js';
import { ensureRuntimeCheckpoints } from './runtime-checkpoint.js';
import { teamListTasks, teamReadConfig, teamReadTask, teamReopenFailedTask } from './team-ops.js';
import { isReplayedReopen } from './state/tasks.js';
import { isTaskBlockedAfterFailures, readTaskFailureRecord, resolveTaskFailureLimit } from './state/task-failures.js';
import { stopWorkerProvider, teamMutationBlocker, updateWorkerLaunch } from './worker-restart.js';
import type { TeamCommandErrorContext } from './team-command-errors.js';
import type { WorkerLaunchDescriptor } from './types.js';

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

/**
 * Runs a failed task again on the same task number, optionally on another model or reasoning effort.
 * The worker is stopped, the task is reopened, the launch is rewritten and the worker is started again.
 * A refusal before the stop leaves the worker running. A refusal after the stop starts the worker again on its
 * current launch, and reports worker_stopped_with_task when that start fails too.
 */
export async function retryTeamTask(input: RetryTeamTaskInput): Promise<RetryTeamTaskResult> {
  const { teamName, cwd, taskId } = input;
  const fail = (error: string, context: TeamCommandErrorContext = {}): Extract<RetryTeamTaskResult, { ok: false }> => ({
    ok: false,
    error,
    context: { team: teamName, task: taskId, command: 'retry', ...context },
  });

  if (runsAsTeamWorker()) return fail('leader_only');

  const config = await teamReadConfig(teamName, cwd);
  if (!config) return fail('team_not_found');
  const task = await teamReadTask(teamName, taskId, cwd);
  if (!task) return fail('task_not_found');
  const workerName = input.worker ?? task.owner ?? '';
  const worker = config.workers.find((entry) => entry.name === workerName);
  if (!worker) return fail('worker_not_found', { worker: workerName });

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
        failures: record.failures.map((failure) => failure.reason),
      });
    }
  } else if (!isReplayedReopen(task, workerName)) {
    return fail('task_not_failed', { worker: workerName, status: task.status });
  }

  const descriptor = worker.launch_descriptor;
  if (!descriptor) return fail('launch_descriptor_unresolvable', { worker: workerName });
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
      });
    }
    throw error;
  }

  const stopped = await stopWorkerProvider(teamName, cwd, config, worker);
  if (!stopped.ok) return fail(stopped.error, { worker: workerName });

  const refuseAfterStop = async (refusal: Extract<RetryTeamTaskResult, { ok: false }>): Promise<RetryTeamTaskResult> => {
    const restarted = await recoverDeadWorkerV2(teamName, cwd, { workerName, instanceId: config.instance_id });
    if (restarted.outcome === 'recovered' || restarted.outcome === 'already_running') return refusal;
    return fail('worker_stopped_with_task', { worker: workerName, task: taskId, code: restarted.error });
  };

  // The worker may have claimed another task between the check and the stop; that task gets a checkpoint and a recovery.
  const claimedMeanwhile = (await teamListTasks(teamName, cwd)).filter((entry) => (
    entry.id !== taskId && entry.status === 'in_progress' && entry.owner === workerName
  ));
  if (claimedMeanwhile.length > 0) {
    const checkpoints = await ensureRuntimeCheckpoints(teamName, workerName, cwd, 'worker_stopped');
    for (const checkpoint of checkpoints) {
      if (!checkpoint.ok) {
        return fail('worker_stopped_with_task', { worker: workerName, task: checkpoint.taskId, code: checkpoint.error });
      }
    }
    const recovered = await recoverDeadWorkerV2(teamName, cwd, { workerName, instanceId: config.instance_id });
    if (recovered.outcome !== 'recovered' && recovered.outcome !== 'already_running') {
      return fail('worker_stopped_with_task', { worker: workerName, task: claimedMeanwhile[0].id, code: recovered.error });
    }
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
      return refuseAfterStop(fail('task_blocked_after_failures', {
        worker: workerName,
        count: blocked.count,
        failures: blocked.failures.map((failure) => failure.reason),
      }));
    }
    const status = reopened.error === 'task_not_failed' ? (await teamReadTask(teamName, taskId, cwd))?.status : undefined;
    return refuseAfterStop(fail(reopened.error, { worker: workerName, status }));
  }

  const current = await teamReadConfig(teamName, cwd);
  if (!current) return refuseAfterStop(fail('team_not_found', { worker: workerName }));
  const currentAssigned = current.workers.find((entry) => entry.name === workerName)?.assigned_tasks ?? [];
  const updated = await updateWorkerLaunch(teamName, cwd, workerName, {
    launch_descriptor: launch,
    assigned_tasks: [...new Set([taskId, ...currentAssigned])],
  });
  if (!updated.ok) return refuseAfterStop(fail(updated.error, { worker: workerName }));

  const started = await recoverDeadWorkerV2(teamName, cwd, { workerName, instanceId: config.instance_id });
  if (started.outcome !== 'recovered' && started.outcome !== 'already_running') {
    return fail('retry_worker_not_started', { worker: workerName, task: taskId, code: started.error });
  }
  return { ok: true, taskId, worker: workerName, attempt: record.total + 1, model: launch.model };
}
