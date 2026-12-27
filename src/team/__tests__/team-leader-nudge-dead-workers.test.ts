/**
 * Regression tests for leader staleness with dead workers (heartbeat.alive === false).
 * A dead worker must not hide a team that needs the leader.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { checkLeaderStaleness } from '../../hooks/team-leader-nudge-hook.js';

const TEAM = 'demo-team';
const DEAD_WORKERS_ENV = 'OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS';

interface WorkerFixture {
  name: string;
  alive: boolean;
  state: string;
}

function writeJsonSync(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf-8');
}

function seedTeam(cwd: string, workers: WorkerFixture[], taskStatuses: string[], nowMs: number): string {
  const stateDir = join(cwd, '.omc', 'state');
  const teamDir = join(stateDir, 'team', TEAM);
  const lastTurnAt = new Date(nowMs).toISOString();

  writeJsonSync(join(teamDir, 'config.json'), {
    workers: workers.map((worker) => ({ name: worker.name })),
    leader_pane_id: '%1',
  });
  for (const worker of workers) {
    writeJsonSync(join(teamDir, 'workers', worker.name, 'status.json'), {
      state: worker.state,
      updated_at: lastTurnAt,
    });
    writeJsonSync(join(teamDir, 'workers', worker.name, 'heartbeat.json'), {
      alive: worker.alive,
      last_turn_at: lastTurnAt,
    });
  }
  taskStatuses.forEach((status, index) => {
    writeJsonSync(join(teamDir, 'tasks', `task-${index + 1}.json`), { id: String(index + 1), status });
  });

  return stateDir;
}

describe('team leader staleness with dead workers', () => {
  let cwd: string;
  let savedDeadWorkersEnv: string | undefined;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-leader-dead-workers-'));
    savedDeadWorkersEnv = process.env[DEAD_WORKERS_ENV];
    process.env[DEAD_WORKERS_ENV] = '1';
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    if (savedDeadWorkersEnv === undefined) delete process.env[DEAD_WORKERS_ENV];
    else process.env[DEAD_WORKERS_ENV] = savedDeadWorkersEnv;
  });

  it('reports stale when every worker is dead and a task is in progress', async () => {
    const nowMs = Date.now();
    const stateDir = seedTeam(
      cwd,
      [
        { name: 'worker-1', alive: false, state: 'working' },
        { name: 'worker-2', alive: false, state: 'failed' },
      ],
      ['in_progress'],
      nowMs,
    );

    const staleness = await checkLeaderStaleness({ stateDir, teamName: TEAM, nowMs });

    expect(staleness.aliveWorkerCount).toBe(0);
    expect(staleness.stale).toBe(true);
    expect(staleness.reason).toMatch(/^no_alive_workers_with_active_tasks/);
  });

  it('reports stale when the alive workers are idle and a dead worker still holds work', async () => {
    const nowMs = Date.now();
    const stateDir = seedTeam(
      cwd,
      [
        { name: 'worker-1', alive: true, state: 'idle' },
        { name: 'worker-2', alive: false, state: 'failed' },
      ],
      ['pending'],
      nowMs,
    );

    const staleness = await checkLeaderStaleness({ stateDir, teamName: TEAM, nowMs });

    expect(staleness.aliveWorkerCount).toBe(1);
    expect(staleness.stale).toBe(true);
    expect(staleness.reason).toMatch(/^all_alive_workers_idle_with_active_tasks/);
  });

  it('does not report stale while an alive worker is still working', async () => {
    const nowMs = Date.now();
    const stateDir = seedTeam(
      cwd,
      [
        { name: 'worker-1', alive: true, state: 'working' },
        { name: 'worker-2', alive: false, state: 'failed' },
      ],
      ['pending'],
      nowMs,
    );

    const staleness = await checkLeaderStaleness({ stateDir, teamName: TEAM, nowMs });

    expect(staleness.stale).toBe(false);
    expect(staleness.reason).toBe('ok');
  });

  it('reports stale when the alive workers are idle, a dead worker is still working, and all tasks are terminal', async () => {
    const nowMs = Date.now();
    const stateDir = seedTeam(
      cwd,
      [
        { name: 'worker-1', alive: true, state: 'idle' },
        { name: 'worker-2', alive: false, state: 'working' },
      ],
      ['completed', 'failed'],
      nowMs,
    );

    const staleness = await checkLeaderStaleness({ stateDir, teamName: TEAM, nowMs });

    expect(staleness.aliveWorkerCount).toBe(1);
    expect(staleness.stale).toBe(true);
    expect(staleness.reason).toMatch(/^all_workers_idle_with_terminal_tasks/);
  });

  it('does not report stale when every worker is dead and only completed tasks remain', async () => {
    const nowMs = Date.now();
    const stateDir = seedTeam(
      cwd,
      [
        { name: 'worker-1', alive: false, state: 'working' },
        { name: 'worker-2', alive: false, state: 'working' },
      ],
      ['completed', 'completed'],
      nowMs,
    );

    const staleness = await checkLeaderStaleness({ stateDir, teamName: TEAM, nowMs });

    expect(staleness.aliveWorkerCount).toBe(0);
    expect(staleness.stale).toBe(false);
    expect(staleness.reason).toBe('ok');
  });

  it('keeps the earlier reason when the only alive worker is idle with a stale heartbeat', async () => {
    const nowMs = Date.now();
    const stateDir = seedTeam(
      cwd,
      [{ name: 'worker-1', alive: true, state: 'idle' }],
      ['pending'],
      nowMs,
    );

    // Heartbeat is older than the default 2 minute threshold at this later time.
    const staleness = await checkLeaderStaleness({ stateDir, teamName: TEAM, nowMs: nowMs + 10 * 60_000 });

    expect(staleness.nonReportingWorkerCount).toBe(1);
    expect(staleness.stale).toBe(true);
    expect(staleness.reason).toMatch(/^all_workers_idle_with_active_tasks/);
  });

  describe('without OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS=1', () => {
    beforeEach(() => {
      delete process.env[DEAD_WORKERS_ENV];
    });

    it('does not report stale when the alive workers are idle and a dead worker still holds work', async () => {
      const nowMs = Date.now();
      const stateDir = seedTeam(
        cwd,
        [
          { name: 'worker-1', alive: true, state: 'idle' },
          { name: 'worker-2', alive: false, state: 'failed' },
        ],
        ['pending'],
        nowMs,
      );

      const staleness = await checkLeaderStaleness({ stateDir, teamName: TEAM, nowMs });

      expect(staleness.aliveWorkerCount).toBe(1);
      expect(staleness.stale).toBe(false);
      expect(staleness.reason).toBe('ok');
    });

    it('does not report stale when every worker is dead and a task is in progress', async () => {
      const nowMs = Date.now();
      const stateDir = seedTeam(
        cwd,
        [
          { name: 'worker-1', alive: false, state: 'working' },
          { name: 'worker-2', alive: false, state: 'failed' },
        ],
        ['in_progress'],
        nowMs,
      );

      const staleness = await checkLeaderStaleness({ stateDir, teamName: TEAM, nowMs });

      expect(staleness.aliveWorkerCount).toBe(0);
      expect(staleness.stale).toBe(false);
      expect(staleness.reason).toBe('ok');
    });

    it('does not report stale when the alive workers are idle, a dead worker is still working, and all tasks are terminal', async () => {
      const nowMs = Date.now();
      const stateDir = seedTeam(
        cwd,
        [
          { name: 'worker-1', alive: true, state: 'idle' },
          { name: 'worker-2', alive: false, state: 'working' },
        ],
        ['completed', 'failed'],
        nowMs,
      );

      const staleness = await checkLeaderStaleness({ stateDir, teamName: TEAM, nowMs });

      expect(staleness.aliveWorkerCount).toBe(1);
      expect(staleness.stale).toBe(false);
      expect(staleness.reason).toBe('ok');
    });
  });
});
