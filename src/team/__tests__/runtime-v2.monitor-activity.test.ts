import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createMonitorFixture } from './helpers/runtime-v2-monitor-fixture.js';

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
});
