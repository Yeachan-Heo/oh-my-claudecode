import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTeamLeaderGuidanceInput, deriveTeamLeaderGuidance, teamWaitGuidance } from '../leader-nudge-guidance.js';
import type { TeamSnapshotV2 } from '../runtime-v2.js';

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

function snapshotWith(workers: SnapshotWorker[]) {
  return {
    workers,
    nonReportingWorkers: [] as string[],
    tasks: { total: 2, pending: 2, blocked: 0, in_progress: 0, completed: 0, failed: 0, items: [] },
  };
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
