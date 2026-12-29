import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTeamLeaderGuidanceInput, deriveTeamLeaderGuidance } from '../leader-nudge-guidance.js';
import type { TeamSnapshotV2 } from '../runtime-v2.js';

type SnapshotWorker = TeamSnapshotV2['workers'][number];

function worker(state: string, providerLiveness: SnapshotWorker['providerLiveness']): SnapshotWorker {
  return { alive: true, providerLiveness, status: { state } } as unknown as SnapshotWorker;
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

  it('returns keep-checking-status when workers are still active', () => {
    const guidance = deriveTeamLeaderGuidance({
      tasks: { pending: 0, blocked: 0, inProgress: 2, completed: 0, failed: 0 },
      workers: { total: 2, alive: 2, idle: 0, nonReporting: 1 },
    });

    expect(guidance.nextAction).toBe('keep-checking-status');
    expect(guidance.reason).toContain('workers_still_active');
  });
});

describe('buildTeamLeaderGuidanceInput', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('counts a live pane with a dead provider as alive without the switch', () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', undefined);

    const guidance = deriveTeamLeaderGuidance(buildTeamLeaderGuidanceInput(snapshotWith([worker('working', 'dead')])));

    expect(guidance.nextAction).toBe('keep-checking-status');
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

    expect(guidance.nextAction).toBe('keep-checking-status');
    expect(guidance.reason).toContain('alive=2,idle=1');
  });

  it('does not treat unknown provider liveness as dead', () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', '1');

    const guidance = deriveTeamLeaderGuidance(buildTeamLeaderGuidanceInput(snapshotWith([worker('working', 'unknown')])));

    expect(guidance.nextAction).toBe('keep-checking-status');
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
});
