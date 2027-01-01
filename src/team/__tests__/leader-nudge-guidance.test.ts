import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTeamLeaderGuidanceInput, deriveTeamLeaderGuidance, teamWaitGuidance } from '../leader-nudge-guidance.js';
import type { TeamSnapshotV2 } from '../runtime-v2.js';
import type { TeamTask } from '../types.js';

type SnapshotWorker = TeamSnapshotV2['workers'][number];

function worker(state: string, providerLiveness: SnapshotWorker['providerLiveness']): SnapshotWorker {
  return { alive: true, providerLiveness, status: { state } } as unknown as SnapshotWorker;
}

function stoppedWorker(alive: boolean, providerLiveness: SnapshotWorker['providerLiveness']): SnapshotWorker {
  return { alive, stoppedOnPurpose: true, providerLiveness, status: { state: 'idle' } } as unknown as SnapshotWorker;
}

function deadWorker(): SnapshotWorker {
  return { alive: false, providerLiveness: 'dead', status: { state: 'working' } } as unknown as SnapshotWorker;
}

function snapshotWith(workers: SnapshotWorker[], items: TeamTask[] = []) {
  return {
    workers,
    nonReportingWorkers: [] as string[],
    tasks: { total: 2, pending: 2, blocked: 0, in_progress: 0, completed: 0, failed: 0, items },
  };
}

function taskWithFailures(id: string, status: TeamTask['status'], count: number): TeamTask {
  const failures = Array.from({ length: count }, () => ({ at: '2026-03-06T00:00:00.000Z', worker: 'worker-1', reason: 'tests red', source: 'worker' }));
  return {
    id,
    subject: `Task ${id}`,
    description: '',
    status,
    created_at: '2026-03-06T00:00:00.000Z',
    failure_record: { count, total: count, failures, retries: [] },
  } as TeamTask;
}

describe('deriveTeamLeaderGuidance', () => {
  it('returns shutdown when all tasks are terminal', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 0, blocked: 0, inProgress: 0, completed: 3, failed: 0 },
      workers: { total: 2, alive: 2, idle: 2, nonReporting: 0 },
    });

    expect(guidance.nextAction).toBe('shutdown');
    expect(guidance.reason).toContain('all_tasks_terminal');
  });

  it('returns reuse-current-team when alive workers are idle but active tasks remain', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 2, blocked: 0, inProgress: 0, completed: 0, failed: 0 },
      workers: { total: 2, alive: 2, idle: 2, nonReporting: 0 },
    });

    expect(guidance.nextAction).toBe('reuse-current-team');
    expect(guidance.reason).toContain('all_alive_workers_idle');
  });

  it('returns launch-new-team when no workers are alive', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 1, blocked: 0, inProgress: 1, completed: 0, failed: 0 },
      workers: { total: 2, alive: 0, idle: 0, nonReporting: 0 },
    });

    expect(guidance.nextAction).toBe('launch-new-team');
    expect(guidance.reason).toContain('no_alive_workers');
    expect(guidance.message).toContain('omc team api recover-worker');
  });

  it('returns wait-for-team when workers are still active', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 0, blocked: 0, inProgress: 2, completed: 0, failed: 0 },
      workers: { total: 2, alive: 2, idle: 0, nonReporting: 1 },
    });

    expect(guidance.nextAction).toBe('wait-for-team');
    expect(guidance.reason).toContain('workers_still_active');
    expect(guidance.message).toContain('team wait <team-name>');
    expect(guidance.message).not.toContain('Keep checking');
  });

  it('names the team wait command and does not suggest polling when a wait is given', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 0, blocked: 0, inProgress: 2, completed: 0, failed: 0 },
      workers: { total: 2, alive: 2, idle: 0, nonReporting: 1 },
      wait: { teamName: 'demo', running: false },
    });

    expect(guidance.nextAction).toBe('wait-for-team');
    expect(guidance.message).toContain('team wait demo');
    expect(guidance.message).toContain('as a background command');
    expect(guidance.message).not.toContain('Keep checking');
  });

  it('tells the leader to end its turn when the wait is already running', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 0, blocked: 0, inProgress: 2, completed: 0, failed: 0 },
      workers: { total: 2, alive: 2, idle: 0, nonReporting: 1 },
      wait: { teamName: 'demo', running: true },
    });

    expect(guidance.nextAction).toBe('wait-for-team');
    expect(guidance.message).toContain('End your turn');
    expect(guidance.message).toContain('already running');
  });

  it('returns check-attention before launching a team when a worker needs attention', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 0, blocked: 0, inProgress: 2, completed: 0, failed: 0 },
      workers: { total: 2, alive: 1, idle: 0, nonReporting: 1 },
      attention: 1,
    });

    expect(guidance.nextAction).toBe('check-attention');
    expect(guidance.reason).toBe('workers_need_attention:count=1');
    expect(guidance.message).toContain('Check the workers listed under attention first');
  });

  it('launches a new team for the same pair without attention', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 0, blocked: 0, inProgress: 2, completed: 0, failed: 0 },
      workers: { total: 2, alive: 1, idle: 0, nonReporting: 1 },
    });

    expect(guidance.nextAction).toBe('launch-new-team');
    expect(guidance.reason).toContain('all_alive_workers_non_reporting');
  });

  it('launches a new team when no workers are alive even with attention', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 1, blocked: 0, inProgress: 0, completed: 0, failed: 0 },
      workers: { total: 2, alive: 0, idle: 0, nonReporting: 0 },
      attention: 1,
    });

    expect(guidance.nextAction).toBe('launch-new-team');
    expect(guidance.reason).toContain('no_alive_workers');
  });

  it('waits when every worker is stopped on purpose and tasks remain', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 2, blocked: 0, inProgress: 0, completed: 0, failed: 0 },
      workers: { total: 2, alive: 0, idle: 0, nonReporting: 0, stopped: 2 },
    });

    expect(guidance.nextAction).toBe('wait-for-team');
    expect(guidance.reason).toBe('workers_stopped_on_purpose:active=2,stopped=2');
    expect(guidance.message).toContain('stopped on purpose');
    expect(guidance.message).toContain('do not launch a new team');
  });

  it('launches a new team when a stopped worker is paired with a dead one', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 2, blocked: 0, inProgress: 0, completed: 0, failed: 0 },
      workers: { total: 2, alive: 0, idle: 0, nonReporting: 0, stopped: 1 },
    });

    expect(guidance.nextAction).toBe('launch-new-team');
    expect(guidance.reason).toContain('no_alive_workers');
  });
});

describe('deriveTeamLeaderGuidance with blocked tasks', () => {
  const terminal = { pending: 0, blocked: 0, inProgress: 0, completed: 2, failed: 1 };

  it('reuses the team instead of shutting it down when no task is open and one is blocked', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: terminal,
      workers: { total: 2, alive: 2, idle: 2, nonReporting: 0 },
      blockedAfterFailures: ['4'],
    });

    expect(guidance.nextAction).toBe('reuse-current-team');
    expect(guidance.reason).toBe('task_blocked_after_failures:4');
    expect(guidance.message).toBe(
      'Task 4 reached the failure limit and is not handed out again. Read its reasons in omc team status, '
      + 'then retry it with --override or drop it. Shut down only after that decision.',
    );
  });

  it('names every blocked task when several reached the limit', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: terminal,
      workers: { total: 2, alive: 2, idle: 2, nonReporting: 0 },
      blockedAfterFailures: ['4', '5'],
    });

    expect(guidance.reason).toBe('task_blocked_after_failures:4,5');
    expect(guidance.message).toContain('Tasks 4, 5 reached the failure limit and are not handed out again.');
    expect(guidance.message).toContain('retry them with --override or drop them');
  });

  it('keeps the state guidance and adds the decision when other work is still open', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 2, blocked: 0, inProgress: 0, completed: 0, failed: 0 },
      workers: { total: 2, alive: 2, idle: 2, nonReporting: 0 },
      blockedAfterFailures: ['4'],
    });

    expect(guidance.nextAction).toBe('reuse-current-team');
    expect(guidance.reason).toContain('all_alive_workers_idle');
    expect(guidance.message).toContain('Reuse the current team and reassign, unblock, or restart the pending work.');
    expect(guidance.message).toContain('Task 4 reached the failure limit; decide on it with omc team status.');
  });

  it('keeps the shutdown guidance and nothing extra without a blocked task', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: terminal,
      workers: { total: 2, alive: 2, idle: 2, nonReporting: 0 },
      blockedAfterFailures: [],
    });

    expect(guidance.nextAction).toBe('shutdown');
    expect(guidance.reason).toContain('all_tasks_terminal');
    expect(guidance.message).not.toContain('failure limit');
  });
});

describe('teamWaitGuidance', () => {
  it('builds the running variant from the team name', () => {
    const text = teamWaitGuidance('fix-the-bug', true);

    expect(text).toContain('team wait fix-the-bug is already running');
    expect(text).toContain('End your turn');
  });
});

describe('buildTeamLeaderGuidanceInput', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('counts a live pane with a dead provider as alive without the switch', () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', undefined);

    const guidance = deriveTeamLeaderGuidance(buildTeamLeaderGuidanceInput(snapshotWith([worker('working', 'dead')])));

    expect(guidance.nextAction).toBe('wait-for-team');
  });

  it('does not count a live pane with a dead provider as alive with the switch', () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', '1');

    const guidance = deriveTeamLeaderGuidance(buildTeamLeaderGuidanceInput(snapshotWith([worker('working', 'dead')])));

    expect(guidance.nextAction).toBe('launch-new-team');
    expect(guidance.reason).toContain('no_alive_workers');
  });

  it('reuses the team when the only live worker is idle and the other provider is dead', () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', '1');

    const guidance = deriveTeamLeaderGuidance(
      buildTeamLeaderGuidanceInput(snapshotWith([worker('working', 'dead'), worker('idle', 'alive')])),
    );

    expect(guidance.nextAction).toBe('reuse-current-team');
    expect(guidance.reason).toContain('alive=1,idle=1');
  });

  it('keeps checking status for the same pair without the switch', () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', undefined);

    const guidance = deriveTeamLeaderGuidance(
      buildTeamLeaderGuidanceInput(snapshotWith([worker('working', 'dead'), worker('idle', 'alive')])),
    );

    expect(guidance.nextAction).toBe('wait-for-team');
    expect(guidance.reason).toContain('alive=2,idle=1');
  });

  it('does not treat unknown provider liveness as dead', () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', '1');

    const guidance = deriveTeamLeaderGuidance(buildTeamLeaderGuidanceInput(snapshotWith([worker('working', 'unknown')])));

    expect(guidance.nextAction).toBe('wait-for-team');
    expect(guidance.reason).toContain('alive=1');
  });

  it('lists a failed task that reached the failure limit as blocked', () => {
    const input = buildTeamLeaderGuidanceInput(snapshotWith(
      [worker('idle', 'alive')],
      [taskWithFailures('4', 'failed', 3), taskWithFailures('5', 'failed', 2)],
    ));

    expect(input.blockedAfterFailures).toEqual(['4']);
  });

  it('does not list a task that was reopened after its override', () => {
    const input = buildTeamLeaderGuidanceInput(snapshotWith(
      [worker('idle', 'alive')],
      [taskWithFailures('4', 'pending', 3)],
    ));

    expect(input.blockedAfterFailures).toEqual([]);
  });

  it('blocks nothing when the failure limit is 0', () => {
    const input = buildTeamLeaderGuidanceInput(
      snapshotWith([worker('idle', 'alive')], [taskWithFailures('4', 'failed', 3)]),
      0,
    );

    expect(input.blockedAfterFailures).toEqual([]);
  });

  it('uses the given failure limit', () => {
    const input = buildTeamLeaderGuidanceInput(
      snapshotWith([worker('idle', 'alive')], [taskWithFailures('4', 'failed', 2)]),
      2,
    );

    expect(input.blockedAfterFailures).toEqual(['4']);
  });

  it('builds the same input with and without the switch when no provider is dead', () => {
    const workers = [worker('idle', 'alive'), worker('working', 'unknown')];

    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', undefined);
    const without = buildTeamLeaderGuidanceInput(snapshotWith(workers));
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', '1');
    const withSwitch = buildTeamLeaderGuidanceInput(snapshotWith(workers));

    expect(withSwitch).toEqual(without);
  });

  it('waits for a team whose workers are all stopped on purpose', () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', undefined);

    const guidance = deriveTeamLeaderGuidance(
      buildTeamLeaderGuidanceInput(snapshotWith([stoppedWorker(true, 'dead'), stoppedWorker(false, 'dead')])),
    );

    expect(guidance.nextAction).toBe('wait-for-team');
    expect(guidance.reason).toBe('workers_stopped_on_purpose:active=2,stopped=2');
  });

  it('waits for a team whose workers are all stopped on purpose with the switch', () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', '1');

    const guidance = deriveTeamLeaderGuidance(
      buildTeamLeaderGuidanceInput(snapshotWith([stoppedWorker(false, 'dead'), stoppedWorker(false, 'dead')])),
    );

    expect(guidance.nextAction).toBe('wait-for-team');
    expect(guidance.reason).toBe('workers_stopped_on_purpose:active=2,stopped=2');
  });

  it('launches a new team when one worker is stopped on purpose and the other is dead', () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', undefined);

    const guidance = deriveTeamLeaderGuidance(
      buildTeamLeaderGuidanceInput(snapshotWith([stoppedWorker(false, 'dead'), deadWorker()])),
    );

    expect(guidance.nextAction).toBe('launch-new-team');
    expect(guidance.reason).toContain('no_alive_workers');
  });

  it('does not count a stopped worker with a live pane as alive or idle', () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', undefined);

    const input = buildTeamLeaderGuidanceInput(snapshotWith([stoppedWorker(true, 'alive'), worker('working', 'alive')]));
    const guidance = deriveTeamLeaderGuidance(input);

    expect(input.workers).toEqual({ total: 2, alive: 1, idle: 0, nonReporting: 0, stopped: 1 });
    expect(guidance.nextAction).toBe('wait-for-team');
    expect(guidance.reason).toContain('alive=1,idle=0');
  });
});
