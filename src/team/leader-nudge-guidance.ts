import { formatOmcCliInvocation } from '../utils/omc-cli-rendering.js';
import { blockedTaskSubject, DEFAULT_TASK_FAILURE_LIMIT, isTaskBlockedAfterFailures } from './state/task-failures.js';
import type { TeamSnapshotV2 } from './runtime-v2.js';

export type TeamLeaderNextAction =
  | 'shutdown'
  | 'reuse-current-team'
  | 'launch-new-team'
  | 'check-attention'
  | 'wait-for-team';

export interface TeamLeaderGuidanceInput {
  tasks: {
    pending: number;
    blocked: number;
    inProgress: number;
    completed: number;
    failed: number;
  };
  workers: {
    total: number;
    alive: number;
    idle: number;
    nonReporting: number;
    /** Workers stopped on purpose (sleep or parked). Absent means 0. */
    stopped?: number;
  };
  /** Number of workers listed under attention by the team status. */
  attention?: number;
  /** Team whose `omc team wait` the leader may run in the background instead of polling. */
  wait?: { teamName: string; running: boolean };
  /** Ids of failed tasks that reached the failure limit and are not handed out again. */
  blockedAfterFailures?: string[];
}

export interface TeamLeaderGuidance {
  nextAction: TeamLeaderNextAction;
  reason: string;
  message: string;
}

function activeTaskCount(input: TeamLeaderGuidanceInput): number {
  return input.tasks.pending + input.tasks.blocked + input.tasks.inProgress;
}

/**
 * Advice to wait for a team with `omc team wait`. A running wait only needs the leader to end its turn.
 */
export function teamWaitGuidance(teamName: string, running: boolean): string {
  const waitCommand = formatOmcCliInvocation(`team wait ${teamName}`);
  if (running) {
    return `Workers are active and ${waitCommand} is already running. End your turn; it wakes you when the team needs you. Do not poll the status.`;
  }
  return `Workers are active. Run ${waitCommand} as a background command, then end your turn. Do not poll the status.`;
}

/**
 * Builds the guidance input from a team snapshot. With OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS=1,
 * a worker whose provider is dead is neither alive nor idle, even if its pane still exists.
 * Dead providers never reach nonReportingWorkers, so that count needs no filter.
 * A worker stopped on purpose is neither alive nor idle; `stopped` counts all such workers.
 * A failed task with `failureLimit` failures is blocked; a limit of 0 blocks nothing.
 */
export function buildTeamLeaderGuidanceInput(
  snapshot: Pick<TeamSnapshotV2, 'tasks' | 'workers' | 'nonReportingWorkers'>,
  failureLimit = DEFAULT_TASK_FAILURE_LIMIT,
): TeamLeaderGuidanceInput {
  const excludeDeadProviders = process.env.OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS === '1';
  const countedWorkers = snapshot.workers.filter(
    (worker) => !excludeDeadProviders || worker.providerLiveness !== 'dead',
  );
  return {
    tasks: {
      pending: snapshot.tasks.pending,
      blocked: snapshot.tasks.blocked,
      inProgress: snapshot.tasks.in_progress,
      completed: snapshot.tasks.completed,
      failed: snapshot.tasks.failed,
    },
    workers: {
      total: snapshot.workers.length,
      alive: countedWorkers.filter((worker) => worker.alive && !worker.stoppedOnPurpose).length,
      idle: countedWorkers.filter(
        (worker) =>
          worker.alive && !worker.stoppedOnPurpose && (worker.status.state === 'idle' || worker.status.state === 'done'),
      ).length,
      nonReporting: snapshot.nonReportingWorkers.length,
      stopped: snapshot.workers.filter((worker) => worker.stoppedOnPurpose).length,
    },
    blockedAfterFailures: snapshot.tasks.items
      .filter((task) => task.status === 'failed' && isTaskBlockedAfterFailures(task, failureLimit))
      .map((task) => task.id),
  };
}

export function deriveTeamLeaderGuidance(input: TeamLeaderGuidanceInput): TeamLeaderGuidance {
  const blocked = input.blockedAfterFailures ?? [];
  if (activeTaskCount(input) === 0 && blocked.length > 0) {
    const many = blocked.length > 1;
    return {
      nextAction: 'reuse-current-team',
      reason: `task_blocked_after_failures:${blocked.join(',')}`,
      message:
        `${blockedTaskSubject(blocked)} reached the failure limit and ${many ? 'are' : 'is'} not handed out again. `
        + `Read ${many ? 'their reasons' : 'its reasons'} in ${formatOmcCliInvocation('team status')}, then retry ${many ? 'them' : 'it'} with --override or drop ${many ? 'them' : 'it'}. `
        + 'Shut down only after that decision.',
    };
  }
  const guidance = deriveStateGuidance(input);
  if (blocked.length === 0) return guidance;
  return {
    ...guidance,
    message: `${guidance.message} ${blockedTaskSubject(blocked)} reached the failure limit; `
      + `decide on ${blocked.length > 1 ? 'them' : 'it'} with ${formatOmcCliInvocation('team status')}.`,
  };
}

function deriveStateGuidance(input: TeamLeaderGuidanceInput): TeamLeaderGuidance {
  const activeTasks = activeTaskCount(input);
  const totalWorkers = Math.max(0, input.workers.total);
  const aliveWorkers = Math.max(0, input.workers.alive);
  const idleWorkers = Math.max(0, input.workers.idle);
  const nonReportingWorkers = Math.max(0, input.workers.nonReporting);
  const stoppedWorkers = Math.max(0, input.workers.stopped ?? 0);
  const attentionWorkers = Math.max(0, input.attention ?? 0);

  if (activeTasks === 0) {
    return {
      nextAction: 'shutdown',
      reason: `all_tasks_terminal:completed=${input.tasks.completed},failed=${input.tasks.failed},workers=${totalWorkers}`,
      message:
        'All tasks are in a terminal state. Review any failures, then shut down or clean up the current team.',
    };
  }

  if (aliveWorkers === 0 && stoppedWorkers > 0 && stoppedWorkers === totalWorkers) {
    return {
      nextAction: 'wait-for-team',
      reason: `workers_stopped_on_purpose:active=${activeTasks},stopped=${stoppedWorkers}`,
      message:
        'Workers are stopped on purpose. Their tasks stay assigned; do not launch a new team or recover the workers.',
    };
  }

  if (aliveWorkers === 0) {
    return {
      nextAction: 'launch-new-team',
      reason: `no_alive_workers:active=${activeTasks},total_workers=${totalWorkers}`,
      message:
        'Active tasks remain, but no workers appear alive. Launch a new team, replace the dead workers, or recover them with `omc team api recover-worker`.',
    };
  }

  if (attentionWorkers > 0) {
    return {
      nextAction: 'check-attention',
      reason: `workers_need_attention:count=${attentionWorkers}`,
      message: `Check the workers listed under attention first. Healthy workers keep running. ${teamWaitGuidance(input.wait?.teamName ?? '<team-name>', input.wait?.running ?? false)}`,
    };
  }

  if (idleWorkers >= aliveWorkers) {
    return {
      nextAction: 'reuse-current-team',
      reason: `all_alive_workers_idle:active=${activeTasks},alive=${aliveWorkers},idle=${idleWorkers}`,
      message:
        'Workers are idle while active tasks remain. Reuse the current team and reassign, unblock, or restart the pending work.',
    };
  }

  if (nonReportingWorkers >= aliveWorkers) {
    return {
      nextAction: 'launch-new-team',
      reason: `all_alive_workers_non_reporting:active=${activeTasks},alive=${aliveWorkers},non_reporting=${nonReportingWorkers}`,
      message:
        'Workers are still marked alive, but none are reporting progress. Launch a replacement team or restart the stuck workers.',
    };
  }

  return {
    nextAction: 'wait-for-team',
    reason: `workers_still_active:active=${activeTasks},alive=${aliveWorkers},idle=${idleWorkers},non_reporting=${nonReportingWorkers}`,
    message: teamWaitGuidance(input.wait?.teamName ?? '<team-name>', input.wait?.running ?? false),
  };
}
