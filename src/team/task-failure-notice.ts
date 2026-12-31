import { createSwallowedErrorLogger } from '../lib/swallowed-error.js';
import {
  isTaskBlockedAfterFailures,
  readTaskFailureRecord,
  resolveTaskFailureLimit,
  taskRetryCommand,
} from './state/task-failures.js';
import { teamReadConfig } from './team-ops.js';
import type { TeamTask } from './types.js';

const logNoticeFailure = createSwallowedErrorLogger('team.task-failure-notice notifyTaskBlocked failed');

/**
 * Tells the leader that a failed task reached the failure limit and is not handed out again.
 * Call it after the failed status is written and the team lock is released; sending under the lock
 * would wait on the leader pane. Never throws: a failed notice is logged and the task write stands.
 */
export async function notifyTaskBlocked(teamName: string, task: TeamTask, cwd: string): Promise<void> {
  try {
    const config = await teamReadConfig(teamName, cwd);
    const limit = resolveTaskFailureLimit(config?.task_failure_limit);
    if (!isTaskBlockedAfterFailures(task, limit)) return;

    const record = readTaskFailureRecord(task);
    const fromWorker = task.owner || record.failures[record.failures.length - 1]?.worker;
    if (!fromWorker) throw new Error(`task ${task.id} has no worker to send the notice from`);

    const workerNames = (config?.workers ?? []).map((worker) => worker.name);
    const reasons = record.failures
      .slice(-record.count)
      .map((failure, index) => `${index + 1}) ${failure.reason}`)
      .join(' ');
    const body = `Task ${task.id} failed ${record.count} times and is not handed out again. `
      + `Reasons: ${reasons} `
      + `Decide with: ${taskRetryCommand(teamName, task, workerNames, true)}`;

    const { executeTeamApiOperation } = await import('./api-interop.js');
    const result = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: fromWorker,
      to_worker: 'leader-fixed',
      body,
    }, cwd);
    if (!result.ok) throw new Error(result.error.message);
  } catch (error) {
    logNoticeFailure(error);
  }
}
