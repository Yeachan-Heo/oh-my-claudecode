import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createMonitorFixture } from './helpers/runtime-v2-monitor-fixture.js';
import { teamStateRoot } from '../state-paths.js';
import { teamReadMonitorSnapshot } from '../team-ops.js';

describe('monitorTeamV2 pane-based stall inference', () => {
  let cwd: string;
  const fixture = createMonitorFixture(() => cwd);
  const { mocks, isolateFixtureRoot, writeConfigAndTask } = fixture;

  beforeEach(fixture.beforeEach);
  afterEach(fixture.afterEach);

  it('keeps the time a pane has been unchanged across monitor cycles', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-unchanged-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');
    const setPane = (capture: string) => {
      mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => (
        { stdout: args[0] === 'capture-pane' ? capture : '', stderr: '' }
      ));
    };
    const { monitorTeamV2 } = await import('../runtime-v2.js');

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T10:00:00.000Z'));
      setPane('> \n');
      const first = await monitorTeamV2('demo-team', cwd);

      vi.setSystemTime(new Date('2026-12-31T10:01:00.000Z'));
      const second = await monitorTeamV2('demo-team', cwd);

      expect(first?.workers[0]?.unchangedSince).toBe('2026-12-31T10:00:00.000Z');
      expect(second?.workers[0]?.unchangedSince).toBe('2026-12-31T10:00:00.000Z');
      expect(second?.workers[0]?.stallReason).toBe('no_work_start_evidence');
      expect(second?.workers[0]?.stallDetail).toBe('assigned work but no work-start evidence; pane is idle at prompt');
      expect(second?.workers[0]?.paneState).toBe('idle');

      vi.setSystemTime(new Date('2026-12-31T10:02:00.000Z'));
      setPane('Reading src/app.ts\n> \n');
      const changed = await monitorTeamV2('demo-team', cwd);

      expect(changed?.workers[0]?.unchangedSince).toBe('2026-12-31T10:02:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores the earlier unchanged time after an unreadable pane', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-unreadable-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');
    const setPane = (capture: string) => {
      mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => (
        { stdout: args[0] === 'capture-pane' ? capture : '', stderr: '' }
      ));
    };
    const { monitorTeamV2 } = await import('../runtime-v2.js');

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T10:00:00.000Z'));
      setPane('> \n');
      const first = await monitorTeamV2('demo-team', cwd);

      vi.setSystemTime(new Date('2026-12-31T10:01:00.000Z'));
      setPane('');
      const unreadable = await monitorTeamV2('demo-team', cwd);

      vi.setSystemTime(new Date('2026-12-31T10:02:00.000Z'));
      setPane('> \n');
      const restored = await monitorTeamV2('demo-team', cwd);

      expect(unreadable?.workers[0]?.unchangedSince).toBeUndefined();
      expect(unreadable?.workers[0]?.paneState).toBeUndefined();
      expect(restored?.workers[0]?.unchangedSince).toBe(first?.workers[0]?.unchangedSince);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a pane of blank lines as a successful read', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-blank-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => (
      { stdout: args[0] === 'capture-pane' ? '\n\n' : '', stderr: '' }
    ));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]?.unchangedSince).toEqual(expect.any(String));
  });

  it('observes a pane change only while the reported status stays the same', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-observed-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');
    const statusPath = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1', 'status.json');
    const writeStatus = (updatedAt: string) => writeFile(statusPath, JSON.stringify({
      state: 'working',
      current_task_id: '1',
      updated_at: updatedAt,
    }), 'utf-8');
    const setPane = (capture: string) => {
      mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => (
        { stdout: args[0] === 'capture-pane' ? capture : '', stderr: '' }
      ));
    };
    const { monitorTeamV2 } = await import('../runtime-v2.js');

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T10:00:00.000Z'));
      await writeStatus('2026-12-31T10:00:00.000Z');
      setPane('> \n');
      const first = await monitorTeamV2('demo-team', cwd);

      vi.setSystemTime(new Date('2026-12-31T10:01:00.000Z'));
      setPane('Reading src/app.ts\n> \n');
      const changed = await monitorTeamV2('demo-team', cwd);

      vi.setSystemTime(new Date('2026-12-31T10:02:00.000Z'));
      const next = await monitorTeamV2('demo-team', cwd);

      expect(first?.workers[0]?.unchangedObserved).toBe(false);
      expect(changed?.workers[0]?.unchangedObserved).toBe(true);
      expect(next?.workers[0]?.unchangedObserved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the observed mark through an unreadable pane and its return', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-observed-unreadable-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');
    const statusPath = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1', 'status.json');
    await writeFile(statusPath, JSON.stringify({
      state: 'working',
      current_task_id: '1',
      updated_at: '2026-12-31T10:00:00.000Z',
    }), 'utf-8');
    const setPane = (capture: string) => {
      mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => (
        { stdout: args[0] === 'capture-pane' ? capture : '', stderr: '' }
      ));
    };
    const { monitorTeamV2 } = await import('../runtime-v2.js');

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T10:00:00.000Z'));
      setPane('> \n');
      await monitorTeamV2('demo-team', cwd);

      vi.setSystemTime(new Date('2026-12-31T10:01:00.000Z'));
      setPane('Reading src/app.ts\n> \n');
      const changed = await monitorTeamV2('demo-team', cwd);

      vi.setSystemTime(new Date('2026-12-31T10:02:00.000Z'));
      setPane('');
      await monitorTeamV2('demo-team', cwd);
      const unreadable = await teamReadMonitorSnapshot('demo-team', cwd);

      vi.setSystemTime(new Date('2026-12-31T10:03:00.000Z'));
      setPane('Reading src/app.ts\n> \n');
      const restored = await monitorTeamV2('demo-team', cwd);

      expect(changed?.workers[0]?.unchangedObserved).toBe(true);
      expect(unreadable?.workerActivityByName?.['worker-1']?.observed).toBe(true);
      expect(restored?.workers[0]?.unchangedObserved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not observe a status write as a pane change', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-status-write-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');
    const statusPath = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1', 'status.json');
    const writeStatus = (updatedAt: string) => writeFile(statusPath, JSON.stringify({
      state: 'working',
      current_task_id: '1',
      updated_at: updatedAt,
    }), 'utf-8');
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => (
      { stdout: args[0] === 'capture-pane' ? '> \n' : '', stderr: '' }
    ));
    const { monitorTeamV2 } = await import('../runtime-v2.js');

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T10:00:00.000Z'));
      await writeStatus('2026-12-31T10:00:00.000Z');
      await monitorTeamV2('demo-team', cwd);

      vi.setSystemTime(new Date('2026-12-31T10:01:00.000Z'));
      await writeStatus('2026-12-31T10:01:00.000Z');
      const written = await monitorTeamV2('demo-team', cwd);

      expect(written?.workers[0]?.unchangedObserved).toBe(false);
      expect(written?.workers[0]?.unchangedSince).toBe('2026-12-31T10:01:00.000Z');
      expect((await teamReadMonitorSnapshot('demo-team', cwd))?.workerActivityByName?.['worker-1']?.observed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
