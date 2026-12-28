import type { TeamSnapshotV2 } from './runtime-v2.js';

export type TeamLeaderNextAction =
  | 'shutdown'
  | 'reuse-current-team'
  | 'launch-new-team'
  | 'keep-checking-status';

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
  };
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
 * Builds the guidance input from a team snapshot. With OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS=1,
 * a worker whose provider is dead is neither alive nor idle, even if its pane still exists.
 * Dead providers never reach nonReportingWorkers, so that count needs no filter.
 */
export function buildTeamLeaderGuidanceInput(
  snapshot: Pick<TeamSnapshotV2, 'tasks' | 'workers' | 'nonReportingWorkers'>,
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
      alive: countedWorkers.filter((worker) => worker.alive).length,
      idle: countedWorkers.filter((worker) => worker.alive && (worker.status.state === 'idle' || worker.status.state === 'done')).length,
      nonReporting: snapshot.nonReportingWorkers.length,
    },
  };
}

export function deriveTeamLeaderGuidance(input: TeamLeaderGuidanceInput): TeamLeaderGuidance {
  const activeTasks = activeTaskCount(input);
  const totalWorkers = Math.max(0, input.workers.total);
  const aliveWorkers = Math.max(0, input.workers.alive);
  const idleWorkers = Math.max(0, input.workers.idle);
  const nonReportingWorkers = Math.max(0, input.workers.nonReporting);

  if (activeTasks === 0) {
    return {
      nextAction: 'shutdown',
      reason: `all_tasks_terminal:completed=${input.tasks.completed},failed=${input.tasks.failed},workers=${totalWorkers}`,
      message:
        'All tasks are in a terminal state. Review any failures, then shut down or clean up the current team.',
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
    nextAction: 'keep-checking-status',
    reason: `workers_still_active:active=${activeTasks},alive=${aliveWorkers},idle=${idleWorkers},non_reporting=${nonReportingWorkers}`,
    message:
      'Workers still appear active. Keep checking team status before intervening.',
  };
}
