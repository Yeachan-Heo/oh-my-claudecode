import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { teamStateRoot } from '../state-paths.js';
import { createMonitorFixture } from './helpers/runtime-v2-monitor-fixture.js';

describe('monitorTeamV2 pane-based stall inference', () => {
  let cwd: string;
  const fixture = createMonitorFixture(() => cwd);
  const { mocks, isolateFixtureRoot, writeConfigAndTask } = fixture;

  beforeEach(fixture.beforeEach);
  afterEach(fixture.afterEach);

  it('keeps no_meaningful_turn_progress across a quiet poll after a turn burst', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-turn-progress-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const workerDir = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1');
    await mkdir(workerDir, { recursive: true });
    const writeReports = async (turnCount: number) => {
      const updatedAt = new Date().toISOString();
      await writeFile(join(workerDir, 'status.json'), JSON.stringify({
        state: 'working',
        current_task_id: '1',
        updated_at: updatedAt,
      }), 'utf-8');
      await writeFile(join(workerDir, 'heartbeat.json'), JSON.stringify({
        pid: 1,
        last_turn_at: updatedAt,
        turn_count: turnCount,
        alive: true,
      }), 'utf-8');
    };
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => ({
      stdout: args[0] === 'capture-pane' ? '> \n' : '',
      stderr: '',
    }));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T11:00:00.000Z'));
      await writeReports(0);
      const initial = await monitorTeamV2('demo-team', cwd);
      expect(initial?.workers[0]?.stallReason).toBeUndefined();

      vi.setSystemTime(new Date('2026-12-31T11:00:01.000Z'));
      await writeReports(6);
      const burst = await monitorTeamV2('demo-team', cwd);
      expect(burst?.workers[0]?.turnsWithoutProgress).toBe(6);
      expect(burst?.workers[0]?.stallReason).toBe('no_meaningful_turn_progress');
      expect(burst?.workers[0]?.unchangedSince).toBe('2026-12-31T11:00:01.000Z');

      vi.setSystemTime(new Date('2026-12-31T11:00:02.000Z'));
      const quiet = await monitorTeamV2('demo-team', cwd);
      expect(quiet?.workers[0]?.turnsWithoutProgress).toBe(6);
      expect(quiet?.workers[0]?.stallReason).toBe('no_meaningful_turn_progress');
      expect(quiet?.workers[0]?.unchangedSince).toBe('2026-12-31T11:00:01.000Z');
      expect(quiet?.nonReportingWorkers).toContain('worker-1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps no_meaningful_turn_progress after an unreadable status report', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-turn-progress-unread-status-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const workerDir = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1');
    await mkdir(workerDir, { recursive: true });
    const statusPath = join(workerDir, 'status.json');
    const heartbeatPath = join(workerDir, 'heartbeat.json');
    const writeReports = async (turnCount: number, updatedAt = new Date().toISOString()) => {
      const status = JSON.stringify({
        state: 'working',
        current_task_id: '1',
        updated_at: updatedAt,
      });
      await writeFile(statusPath, status, 'utf-8');
      await writeFile(heartbeatPath, JSON.stringify({
        pid: 1,
        last_turn_at: updatedAt,
        turn_count: turnCount,
        alive: true,
      }), 'utf-8');
      return { status, heartbeat: await readFile(heartbeatPath, 'utf-8') };
    };
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => ({
      stdout: args[0] === 'capture-pane' ? '> \n' : '',
      stderr: '',
    }));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T11:00:00.000Z'));
      await writeReports(0);
      const initial = await monitorTeamV2('demo-team', cwd);
      expect(initial?.workers[0]?.stallReason).toBeUndefined();

      vi.setSystemTime(new Date('2026-12-31T11:00:01.000Z'));
      const working = await writeReports(6);
      const burst = await monitorTeamV2('demo-team', cwd);
      expect(burst?.workers[0]?.turnsWithoutProgress).toBe(6);
      expect(burst?.workers[0]?.stallReason).toBe('no_meaningful_turn_progress');
      expect(burst?.workers[0]?.unchangedSince).toBe('2026-12-31T11:00:01.000Z');

      vi.setSystemTime(new Date('2026-12-31T11:00:02.000Z'));
      await rm(statusPath, { force: true });
      const unreadable = await monitorTeamV2('demo-team', cwd);
      expect(unreadable?.workers[0]?.unchangedSince).toBe('2026-12-31T11:00:01.000Z');

      vi.setSystemTime(new Date('2026-12-31T11:00:03.000Z'));
      await writeFile(statusPath, working.status, 'utf-8');
      await writeFile(heartbeatPath, working.heartbeat, 'utf-8');
      const restored = await monitorTeamV2('demo-team', cwd);
      expect(restored?.workers[0]?.turnsWithoutProgress).toBe(6);
      expect(restored?.workers[0]?.stallReason).toBe('no_meaningful_turn_progress');
      expect(restored?.workers[0]?.unchangedSince).toBe('2026-12-31T11:00:01.000Z');

      // The saved task ended while the status could not be read: its turns no longer count.
      vi.setSystemTime(new Date('2026-12-31T11:00:04.000Z'));
      await rm(statusPath, { force: true });
      const taskPath = join(teamStateRoot(cwd, 'demo-team'), 'tasks', '1.json');
      const task = JSON.parse(await readFile(taskPath, 'utf-8')) as Record<string, unknown>;
      await writeFile(taskPath, JSON.stringify({ ...task, status: 'completed' }), 'utf-8');
      const ended = await monitorTeamV2('demo-team', cwd);
      expect(ended?.workers[0]?.turnsWithoutProgress).toBe(0);
      expect(ended?.workers[0]?.stallReason).not.toBe('no_meaningful_turn_progress');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps no_meaningful_turn_progress for a working worker whose status names no current task', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-inferred-task-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const workerDir = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1');
    await mkdir(workerDir, { recursive: true });
    const writeReports = async (turnCount: number) => {
      const updatedAt = new Date().toISOString();
      await writeFile(join(workerDir, 'status.json'), JSON.stringify({
        state: 'working',
        updated_at: updatedAt,
      }), 'utf-8');
      await writeFile(join(workerDir, 'heartbeat.json'), JSON.stringify({
        pid: 1,
        last_turn_at: updatedAt,
        turn_count: turnCount,
        alive: true,
      }), 'utf-8');
    };
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => ({
      stdout: args[0] === 'capture-pane' ? '> \n' : '',
      stderr: '',
    }));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T11:00:00.000Z'));
      await writeReports(0);
      const initial = await monitorTeamV2('demo-team', cwd);
      expect(initial?.workers[0]?.turnsWithoutProgress).toBe(0);
      expect(initial?.workers[0]?.stallReason).toBeUndefined();

      vi.setSystemTime(new Date('2026-12-31T11:00:01.000Z'));
      await writeReports(6);
      const burst = await monitorTeamV2('demo-team', cwd);
      expect(burst?.workers[0]?.turnsWithoutProgress).toBe(6);
      expect(burst?.workers[0]?.stallReason).toBe('no_meaningful_turn_progress');

      vi.setSystemTime(new Date('2026-12-31T11:00:02.000Z'));
      const quiet = await monitorTeamV2('demo-team', cwd);
      expect(quiet?.workers[0]?.turnsWithoutProgress).toBe(6);
      expect(quiet?.workers[0]?.stallReason).toBe('no_meaningful_turn_progress');
      expect(quiet?.nonReportingWorkers).toContain('worker-1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a heartbeat without turn_count as no turns and keeps the snapshot writable', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-empty-heartbeat-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const teamRoot = teamStateRoot(cwd, 'demo-team');
    const workerDir = join(teamRoot, 'workers', 'worker-1');
    await mkdir(workerDir, { recursive: true });
    await writeFile(join(workerDir, 'status.json'), JSON.stringify({
      state: 'working', current_task_id: '1', updated_at: new Date().toISOString(),
    }), 'utf-8');
    // The read-only worker placeholder written before launch.
    await writeFile(join(workerDir, 'heartbeat.json'), '{}\n', 'utf-8');

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const first = await monitorTeamV2('demo-team', cwd);
    const second = await monitorTeamV2('demo-team', cwd);

    expect(first?.workers[0]?.turnsWithoutProgress).toBe(0);
    expect(second?.workers[0]?.turnsWithoutProgress).toBe(0);
    const snapshot = JSON.parse(await readFile(join(teamRoot, 'monitor-snapshot.json'), 'utf-8'));
    expect(snapshot.workerTurnCountByName).toEqual({});
    expect(snapshot.workerTurnBaselineByName).toEqual({});
  });

  it('keeps the last count, baseline and activity time when a heartbeat has a turn_count that is not finite', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-infinite-heartbeat-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const teamRoot = teamStateRoot(cwd, 'demo-team');
    const workerDir = join(teamRoot, 'workers', 'worker-1');
    await mkdir(workerDir, { recursive: true });
    const heartbeat = (turnCount: string) => writeFile(
      join(workerDir, 'heartbeat.json'),
      `{"pid":1,"last_turn_at":"2026-12-31T11:00:00.000Z","turn_count":${turnCount},"alive":true}`,
      'utf-8',
    );
    const saved = async () => JSON.parse(await readFile(join(teamRoot, 'monitor-snapshot.json'), 'utf-8'));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T11:00:00.000Z'));
      await writeFile(join(workerDir, 'status.json'), JSON.stringify({
        state: 'working', current_task_id: '1', updated_at: '2026-12-31T11:00:00.000Z',
      }), 'utf-8');
      await heartbeat('100');
      const first = await monitorTeamV2('demo-team', cwd);
      const before = await saved();
      expect(before.workerTurnCountByName).toEqual({ 'worker-1': 100 });

      vi.setSystemTime(new Date('2026-12-31T11:00:05.000Z'));
      // JSON.parse reads this number as Infinity.
      await heartbeat('1e309');
      const second = await monitorTeamV2('demo-team', cwd);
      const after = await saved();
      expect(after.workerTurnCountByName).toEqual(before.workerTurnCountByName);
      expect(after.workerTurnBaselineByName).toEqual(before.workerTurnBaselineByName);
      expect(first?.workers[0]?.unchangedSince).toBe('2026-12-31T11:00:00.000Z');
      expect(second?.workers[0]?.unchangedSince).toBe('2026-12-31T11:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not count a poll without heartbeat.json as lost turns when turns resume', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-missing-heartbeat-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const workerDir = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1');
    await mkdir(workerDir, { recursive: true });
    const heartbeatPath = join(workerDir, 'heartbeat.json');
    const writeReports = async (turnCount: number | null) => {
      const updatedAt = new Date().toISOString();
      await writeFile(join(workerDir, 'status.json'), JSON.stringify({
        state: 'working', current_task_id: '1', updated_at: updatedAt,
      }), 'utf-8');
      if (turnCount === null) {
        await rm(heartbeatPath, { force: true });
        return;
      }
      await writeFile(heartbeatPath, JSON.stringify({
        pid: 1, last_turn_at: updatedAt, turn_count: turnCount, alive: true,
      }), 'utf-8');
    };
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => ({
      stdout: args[0] === 'capture-pane' ? '> \n' : '',
      stderr: '',
    }));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T11:00:00.000Z'));
      await writeReports(100);
      const first = await monitorTeamV2('demo-team', cwd);
      expect(first?.workers[0]?.turnsWithoutProgress).toBe(0);

      vi.setSystemTime(new Date('2026-12-31T11:00:01.000Z'));
      await writeReports(null);
      const missing = await monitorTeamV2('demo-team', cwd);
      expect(missing?.workers[0]?.turnsWithoutProgress).toBe(0);

      vi.setSystemTime(new Date('2026-12-31T11:00:02.000Z'));
      await writeReports(100);
      const back = await monitorTeamV2('demo-team', cwd);
      expect(back?.workers[0]?.turnsWithoutProgress).toBe(0);
      expect(back?.workers[0]?.stallReason).toBeUndefined();

      vi.setSystemTime(new Date('2026-12-31T11:00:03.000Z'));
      await writeReports(103);
      const resumed = await monitorTeamV2('demo-team', cwd);
      expect(resumed?.workers[0]?.turnsWithoutProgress).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the unchanged time while only the heartbeat time moves on or the heartbeat is missing', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-heartbeat-only-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const workerDir = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1');
    await mkdir(workerDir, { recursive: true });
    await writeFile(join(workerDir, 'status.json'), JSON.stringify({
      state: 'working', current_task_id: '1', updated_at: '2026-12-31T11:00:00.000Z',
    }), 'utf-8');
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => ({
      stdout: args[0] === 'capture-pane' ? '> \n' : '',
      stderr: '',
    }));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const pollAt = async (time: string, turnCount: number | null): Promise<string | undefined> => {
        vi.setSystemTime(new Date(time));
        if (turnCount === null) await rm(join(workerDir, 'heartbeat.json'), { force: true });
        else await writeFile(join(workerDir, 'heartbeat.json'), JSON.stringify({
          pid: 1, last_turn_at: time, turn_count: turnCount, alive: true,
        }), 'utf-8');
        return (await monitorTeamV2('demo-team', cwd))?.workers[0]?.unchangedSince;
      };
      expect(await pollAt('2026-12-31T11:00:00.000Z', 1)).toBe('2026-12-31T11:00:00.000Z');
      expect(await pollAt('2026-12-31T11:02:00.000Z', 1)).toBe('2026-12-31T11:00:00.000Z');
      expect(await pollAt('2026-12-31T11:03:00.000Z', null)).toBe('2026-12-31T11:00:00.000Z');
      expect(await pollAt('2026-12-31T11:03:30.000Z', 1)).toBe('2026-12-31T11:00:00.000Z');
      expect(await pollAt('2026-12-31T11:04:00.000Z', 2)).toBe('2026-12-31T11:04:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the unchanged time while the status file is missing or half written', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-status-unread-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const workerDir = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1');
    await mkdir(workerDir, { recursive: true });
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => ({
      stdout: args[0] === 'capture-pane' ? '> \n' : '',
      stderr: '',
    }));
    const statusPath = join(workerDir, 'status.json');
    const working = JSON.stringify({ state: 'working', current_task_id: '1', updated_at: '2026-12-31T11:00:00.000Z' });
    const blocked = JSON.stringify({ state: 'blocked', current_task_id: '1', updated_at: '2026-12-31T11:05:00.000Z' });

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const pollAt = async (time: string, status: string | null): Promise<string | undefined> => {
        vi.setSystemTime(new Date(time));
        if (status === null) await rm(statusPath, { force: true });
        else await writeFile(statusPath, status, 'utf-8');
        return (await monitorTeamV2('demo-team', cwd))?.workers[0]?.unchangedSince;
      };
      const start = '2026-12-31T11:00:00.000Z';
      expect(await pollAt(start, working)).toBe(start);
      expect(await pollAt('2026-12-31T11:01:00.000Z', null)).toBe(start);
      expect(await pollAt('2026-12-31T11:02:00.000Z', working.slice(0, 20))).toBe(start);
      expect(await pollAt('2026-12-31T11:03:00.000Z', working)).toBe(start);
      // A new status is still activity, also right after a failed read.
      expect(await pollAt('2026-12-31T11:04:00.000Z', null)).toBe(start);
      expect(await pollAt('2026-12-31T11:05:00.000Z', blocked)).toBe('2026-12-31T11:05:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not add up the turns of a worker that takes a few turns between polls', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-turn-pace-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const workerDir = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1');
    await mkdir(workerDir, { recursive: true });
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => ({
      stdout: args[0] === 'capture-pane' ? '> \n' : '',
      stderr: '',
    }));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Steady work, then a burst, then steady work again: only the burst is flagged.
      const polls: Array<[number, number]> = [[0, 0], [3, 3], [6, 3], [9, 3], [9, 3], [16, 7], [16, 7], [18, 2]];
      for (const [index, [turnCount, expected]] of polls.entries()) {
        vi.setSystemTime(new Date(Date.UTC(2026, 11, 31, 11, 0, index)));
        const updatedAt = new Date().toISOString();
        await writeFile(join(workerDir, 'status.json'), JSON.stringify({
          state: 'working', current_task_id: '1', updated_at: updatedAt,
        }), 'utf-8');
        await writeFile(join(workerDir, 'heartbeat.json'), JSON.stringify({
          pid: 1, last_turn_at: updatedAt, turn_count: turnCount, alive: true,
        }), 'utf-8');
        const worker = (await monitorTeamV2('demo-team', cwd))?.workers[0];
        expect([index, worker?.turnsWithoutProgress, worker?.stallReason]).toEqual(
          [index, expected, expected > 5 ? 'no_meaningful_turn_progress' : undefined],
        );
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
