import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { canonicalizeTeamConfigWorkers } from '../worker-canonicalization.js';
import { awaitWorkerLaunchAcknowledgement, prepareWorkerLaunchAttempt } from '../worker-launch-ack.js';
import { createTeamInstanceBinding, disposeTeamInstance, reserveTeamInstance } from '../team-instance.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';
import { buildTeamLeaderGuidanceInput, deriveTeamLeaderGuidance } from '../leader-nudge-guidance.js';
import { deriveWorkerAttention } from '../worker-attention.js';

const TEAM_INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const REPLACEMENT_INSTANCE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FINAL_DISPOSAL_AUTHORIZATION = {
  protocol: 'caller-owned-final-state-v1' as const,
  providers: 'disposed' as const,
  panes: 'disposed' as const,
  worktrees: 'disposed' as const,
};

function fixtureProcessStartIdentity(): string {
  if (process.platform === 'darwin') return 'darwin:1:0';
  if (process.platform === 'linux') return 'linux:1';
  if (process.platform === 'win32') return 'win32:1';
  return `${process.platform}:fixture`;
}

const mocks = vi.hoisted(() => {
  const tmuxServerIdentity = {
    socket_path: '/tmp/omc-test-tmux.sock',
    server_pid: 4242,
    process_started_at: process.platform === 'darwin'
      ? 'darwin:1700000000:123456'
      : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
  };
  const getWorkerLiveness = vi.fn(async (_paneId?: string): Promise<'alive' | 'dead' | 'unknown'> => 'alive');
  return {
    tmuxServerIdentity,
    getWorkerLiveness,
    getOwnedWorkerLiveness: vi.fn(async (ownership: { provider: string; tmuxServerIdentity?: typeof tmuxServerIdentity }) => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown' as const;
      return getWorkerLiveness();
    }),
    captureOwnedTeamPane: vi.fn(async () => '> \n'),
    execFile: vi.fn(),
    tmuxExecAsync: vi.fn(),
    // When set, replaces the provider liveness read; the real read is used otherwise.
    providerLivenessOverride: null as null | (() => Promise<'alive' | 'dead' | 'unknown'>),
  };
});

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: mocks.execFile,
  };
});

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return {
    ...actual,
    tmuxExecAsync: mocks.tmuxExecAsync,
  };
});

vi.mock('../tmux-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tmux-session.js')>();
  return {
    ...actual,
    getWorkerLiveness: mocks.getWorkerLiveness,
    getOwnedWorkerLiveness: mocks.getOwnedWorkerLiveness,
    captureOwnedTeamPane: mocks.captureOwnedTeamPane,
  };
});

vi.mock('../worker-provider-liveness.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker-provider-liveness.js')>();
  return {
    ...actual,
    getWorkerProviderLiveness: (...args: Parameters<typeof actual.getWorkerProviderLiveness>) =>
      mocks.providerLivenessOverride ? mocks.providerLivenessOverride() : actual.getWorkerProviderLiveness(...args),
  };
});

describe('monitorTeamV2 pane-based stall inference', () => {
  let cwd: string;
  let restoreFixtureEnv: (() => void) | undefined;

  function isolateFixtureRoot(root: string): void {
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const previousOmcStateDir = process.env.OMC_STATE_DIR;
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    delete process.env.OMC_STATE_DIR;
    restoreFixtureEnv = () => {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousOmcStateDir;
    };
  }

  beforeEach(() => {
    vi.resetModules();
    mocks.providerLivenessOverride = null;
    mocks.getWorkerLiveness.mockReset();
    mocks.getOwnedWorkerLiveness.mockReset();
    mocks.captureOwnedTeamPane.mockReset();
    mocks.execFile.mockReset();
    mocks.tmuxExecAsync.mockReset();
    mocks.getWorkerLiveness.mockResolvedValue('alive');
    mocks.getOwnedWorkerLiveness.mockImplementation(async (ownership: {
      provider: string;
      tmuxServerIdentity?: typeof mocks.tmuxServerIdentity;
    }) => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown';
      return mocks.getWorkerLiveness();
    });
    mocks.captureOwnedTeamPane.mockImplementation(async () => {
      const captured = await mocks.tmuxExecAsync(['capture-pane']);
      return typeof captured?.stdout === 'string' ? captured.stdout : '';
    });
    mocks.execFile.mockImplementation((_cmd: string, args: string[], cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      if (args[0] === 'capture-pane') {
        cb(null, '> \n', '');
        return;
      }
      cb(null, '', '');
    });
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => {
      if (args[0] === 'capture-pane') {
        return { stdout: '> \n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
  });

  afterEach(async () => {
    restoreFixtureEnv?.();
    restoreFixtureEnv = undefined;
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  async function writeConfigAndTask(
    taskStatus: 'pending' | 'in_progress' = 'pending',
    instanceId = TEAM_INSTANCE_ID,
    reserve = true,
    workerCli?: string,
  ): Promise<void> {
    if (reserve) await reserveTeamInstance({ teamName: 'demo-team', cwd, instanceId });
    const teamRoot = teamStateRoot(cwd, 'demo-team');
    await mkdir(join(teamRoot, 'tasks'), { recursive: true });
    await mkdir(join(teamRoot, 'workers', 'worker-1'), { recursive: true });
    await writeFile(join(teamRoot, 'config.json'), JSON.stringify({
      name: 'demo-team',
      instance_id: instanceId,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [{
        name: 'worker-1',
        index: 1,
        role: 'claude',
        assigned_tasks: ['1'],
        pane_id: '%2',
        working_dir: cwd,
        ...(workerCli ? { worker_cli: workerCli } : {}),
      }],
      created_at: new Date().toISOString(),
      tmux_session: 'demo-session:0',
      tmux_server_identity: mocks.tmuxServerIdentity,
      leader_pane_id: '%1',
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 2,
      team_state_root: teamRoot,
      workspace_mode: 'single',
    }, null, 2), 'utf-8');
    await writeFile(join(teamRoot, 'tasks', '1.json'), JSON.stringify({
      id: '1',
      subject: 'Demo task',
      description: 'Investigate a worker stall',
      status: taskStatus,
      owner: taskStatus === 'in_progress' ? 'worker-1' : undefined,
      created_at: new Date().toISOString(),
    }, null, 2), 'utf-8');
  }

  it('flags pane-idle workers with assigned work but no work-start evidence', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.nonReportingWorkers).toContain('worker-1');
    expect(snapshot?.recommendations).toContain(
      'Investigate worker-1: assigned work but no work-start evidence; pane is idle at prompt',
    );
  });

  const monitorWithPane = async (prefix: string, capture: string) => {
    cwd = await mkdtemp(join(tmpdir(), prefix));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => (
      { stdout: args[0] === 'capture-pane' ? capture : '', stderr: '' }
    ));
    const { monitorTeamV2 } = await import('../runtime-v2.js');
    return monitorTeamV2('demo-team', cwd);
  };

  it.each([
    ['a Claude files dialog', 'Do you trust the files in this folder?\n❯ No, exit\n  Yes, proceed\n', 'waiting at a trust dialog'],
    ['the Codex folder dialog', 'Trust this folder?\n› 1. Yes, trust this folder\n  2. No, continue without trust\n', 'waiting at a trust dialog'],
    ['the Cursor workspace notice', '⚠ Workspace Trust Required\n  • Pass --trust, --yolo, or -f if you trust this directory\n', 'stopped at the Cursor workspace trust notice'],
  ])('flags a worker stopped at %s and names it, not an idle prompt', async (_label, capture, waitsAt) => {
    const snapshot = await monitorWithPane('omc-runtime-v2-monitor-trust-', capture);

    expect(snapshot?.nonReportingWorkers).toContain('worker-1');
    expect(snapshot?.recommendations).toContain(
      `Investigate worker-1: assigned work but no work-start evidence; pane is ${waitsAt}`,
    );
  });

  const monitorCursorPane = async (capture: string) => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-cursor-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress', TEAM_INSTANCE_ID, true, 'cursor');
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => (
      { stdout: args[0] === 'capture-pane' ? capture : '', stderr: '' }
    ));
    const { monitorTeamV2 } = await import('../runtime-v2.js');
    return monitorTeamV2('demo-team', cwd);
  };

  it('reads a Cursor worker with the Cursor prompt and flags it when no work started', async () => {
    const snapshot = await monitorCursorPane('→ ready\n');

    expect(snapshot?.nonReportingWorkers).toEqual(['worker-1']);
  });

  it('does not flag a Cursor worker whose pane shows the stop hint', async () => {
    const snapshot = await monitorCursorPane('→ ready\nctrl+c to stop\n');

    expect(snapshot?.nonReportingWorkers).toEqual([]);
  });

  it('does not flag a busy pane, even one whose output quotes a trust dialog', async () => {
    const snapshot = await monitorWithPane(
      'omc-runtime-v2-monitor-busy-trust-',
      'Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, quit\n· Thinking…\n❯ \n',
    );

    expect(snapshot?.nonReportingWorkers).toEqual([]);
    expect(snapshot?.workers[0]?.paneState).toBe('busy');
  });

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

  const providerFailureRecord = (overrides: Record<string, unknown> = {}) => ({
    schema_version: 1,
    error: 'rate_limit',
    error_class: 'transient',
    launch_attempt_id: null,
    at: '2026-12-31T10:00:00.000Z',
    ...overrides,
  });

  const writeProviderFailure = async (content: string): Promise<void> => {
    const workerDir = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1');
    await writeFile(join(workerDir, 'provider-failure.json'), content, 'utf-8');
  };

  const setWorkerLaunchAttempt = async (attemptId: string): Promise<void> => {
    const configPath = join(teamStateRoot(cwd, 'demo-team'), 'config.json');
    const config = JSON.parse(await readFile(configPath, 'utf-8'));
    config.workers[0].launch_attempt_id = attemptId;
    await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8');
  };

  it('reports the provider error recorded for an idle worker', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-provider-error-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    await writeProviderFailure(JSON.stringify(providerFailureRecord()));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]?.providerFailure).toEqual({
      error: 'rate_limit',
      at: '2026-12-31T10:00:00.000Z',
      launch_attempt_id: null,
    });
  });

  it('omits the provider error while the pane shows the worker busy', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-provider-busy-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');
    await writeProviderFailure(JSON.stringify(providerFailureRecord()));
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => (
      {
        stdout: args[0] === 'capture-pane'
          ? 'Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, quit\n· Thinking…\n❯ \n'
          : '',
        stderr: '',
      }
    ));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]?.paneState).toBe('busy');
    expect(snapshot?.workers[0]?.providerFailure).toBeUndefined();
  });

  it.each([
    ['the same launch attempt', 'attempt-a', 'attempt-a', { error: 'rate_limit', at: '2026-12-31T10:00:00.000Z', launch_attempt_id: 'attempt-a' }],
    ['another launch attempt', 'attempt-b', 'attempt-a', undefined],
  ])('reads a provider error only for %s', async (_label, workerAttempt, recordedAttempt, expected) => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-provider-attempt-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    await setWorkerLaunchAttempt(workerAttempt);
    await writeProviderFailure(JSON.stringify(providerFailureRecord({ launch_attempt_id: recordedAttempt })));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]?.providerFailure).toEqual(expected);
  });

  it.each([
    ['invalid JSON', '{"schema_version":1,'],
    ['an unknown schema version', JSON.stringify(providerFailureRecord({ schema_version: 2 }))],
    ['an error code outside the contract', JSON.stringify(providerFailureRecord({ error: 'Rate Limit' }))],
    ['an unparseable timestamp', JSON.stringify(providerFailureRecord({ at: 'soon' }))],
  ])('ignores a provider-failure file with %s and still returns the snapshot', async (_label, content) => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-provider-malformed-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    await writeProviderFailure(content);

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]?.name).toBe('worker-1');
    expect(snapshot?.workers[0]?.providerFailure).toBeUndefined();
  });

  it('derives a provider_error attention entry for a worker with an open task', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-provider-attention-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    await writeProviderFailure(JSON.stringify(providerFailureRecord()));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);
    const attention = snapshot
      ? deriveWorkerAttention(snapshot, { now: Date.parse('2026-12-31T10:05:00.000Z') })
      : null;

    expect(attention).toEqual([{
      worker: 'worker-1',
      kind: 'provider_error',
      reason: 'the provider returned rate_limit',
      since: '2026-12-31T10:00:00.000Z',
      task_ids: ['1'],
      key: 'provider_error:worker-1:rate_limit',
    }]);
  });

  it('keeps the dead kind over a recorded provider error', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-provider-dead-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    await writeProviderFailure(JSON.stringify(providerFailureRecord()));
    mocks.getWorkerLiveness.mockResolvedValue('dead');

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);
    const attention = snapshot
      ? deriveWorkerAttention(snapshot, { now: Date.parse('2026-12-31T10:05:00.000Z') })
      : null;

    expect(attention?.map((entry) => entry.kind)).toEqual(['dead']);
  });

  it('derives no provider_error entry once the worker has no open task', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-provider-closed-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    await writeFile(join(teamStateRoot(cwd, 'demo-team'), 'tasks', '1.json'), JSON.stringify({
      id: '1',
      subject: 'Demo task',
      description: 'Finished before the error',
      status: 'completed',
      owner: 'worker-1',
      created_at: new Date().toISOString(),
    }), 'utf-8');
    await writeProviderFailure(JSON.stringify(providerFailureRecord()));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);
    const attention = snapshot
      ? deriveWorkerAttention(snapshot, { now: Date.parse('2026-12-31T10:05:00.000Z') })
      : null;

    expect(attention).toEqual([]);
  });

  it('flags an idle worker whose earlier output mentions loading', async () => {
    const snapshot = await monitorWithPane(
      'omc-runtime-v2-monitor-loading-',
      '⏺ Fixed the lazy loading regression in src/app.ts and reran the tests.\n❯ \n',
    );

    expect(snapshot?.recommendations).toContain(
      'Investigate worker-1: assigned work but no work-start evidence; pane is idle at prompt',
    );
  });

  it('surfaces missing blocker task ids in monitor recommendations', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-missing-blocker-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');
    const teamRoot = teamStateRoot(cwd, 'demo-team');
    await writeFile(join(teamRoot, 'tasks', '1.json'), JSON.stringify({
      id: '1',
      subject: 'Blocked task',
      description: 'Depends on missing task 13',
      status: 'pending',
      owner: 'worker-1',
      blocked_by: ['13'],
      depends_on: ['13'],
      created_at: new Date().toISOString(),
    }, null, 2), 'utf-8');

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.nonReportingWorkers).toContain('worker-1');
    expect(snapshot?.recommendations).toContain(
      'Investigate worker-1: task-1 is blocked by missing task ids [13]; pane is idle at prompt',
    );
    expect(snapshot?.recommendations).toContain(
      'Investigate task-1: depends on missing task ids [13]',
    );
  });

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

  it('keeps the unchanged time while only the heartbeat time moves on', async () => {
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
      const pollAt = async (time: string, turnCount: number): Promise<string | undefined> => {
        vi.setSystemTime(new Date(time));
        await writeFile(join(workerDir, 'heartbeat.json'), JSON.stringify({
          pid: 1, last_turn_at: time, turn_count: turnCount, alive: true,
        }), 'utf-8');
        return (await monitorTeamV2('demo-team', cwd))?.workers[0]?.unchangedSince;
      };
      expect(await pollAt('2026-12-31T11:00:00.000Z', 1)).toBe('2026-12-31T11:00:00.000Z');
      expect(await pollAt('2026-12-31T11:02:00.000Z', 1)).toBe('2026-12-31T11:00:00.000Z');
      expect(await pollAt('2026-12-31T11:04:00.000Z', 2)).toBe('2026-12-31T11:04:00.000Z');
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

  it('does not flag a worker when pane evidence shows active work despite missing reports', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-active-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    mocks.execFile.mockImplementation((_cmd: string, args: string[], cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      if (args[0] === 'capture-pane') {
        cb(null, 'Working on task...\n  esc to interrupt\n', '');
        return;
      }
      cb(null, '', '');
    });
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => {
      if (args[0] === 'capture-pane') {
        return { stdout: 'Working on task...\n  esc to interrupt\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.nonReportingWorkers).toEqual([]);
  });



  it('does not mark unknown pane liveness as dead or recommend reassignment', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-unknown-liveness-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const teamRoot = teamStateRoot(cwd, 'demo-team');
    await writeFile(join(teamRoot, 'monitor-snapshot.json'), JSON.stringify({
      taskStatusById: { 1: 'in_progress' },
      workerAliveByName: { 'worker-1': true },
      workerLivenessByName: { 'worker-1': 'alive' },
      workerStateByName: { 'worker-1': 'working' },
      workerTurnCountByName: { 'worker-1': 1 },
      workerTaskIdByName: { 'worker-1': '1' },
      mailboxNotifiedByMessageId: {},
      completedEventTaskIds: {},
    }, null, 2), 'utf-8');
    mocks.getWorkerLiveness.mockResolvedValueOnce('unknown');

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const { readTeamEventsByType } = await import('../events.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]?.alive).toBe(false);
    expect(snapshot?.workers[0]?.liveness).toBe('unknown');
    expect(snapshot?.deadWorkers).toEqual([]);
    expect(snapshot?.recommendations).not.toContain('Reassign task-1 from dead worker-1');
    await expect(readTeamEventsByType('demo-team', 'worker_stopped', cwd)).resolves.toEqual([]);
  });

  it('does not flag a worker when pane evidence shows startup bootstrapping instead of idle readiness', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-bootstrap-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');
    mocks.execFile.mockImplementation((_cmd: string, args: string[], cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      if (args[0] === 'capture-pane') {
        cb(null, 'model: loading\ngpt-5.3-codex high · 80% left\n', '');
        return;
      }
      cb(null, '', '');
    });
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => {
      if (args[0] === 'capture-pane') {
        return { stdout: 'model: loading\ngpt-5.3-codex high · 80% left\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.nonReportingWorkers).toEqual([]);
  });

  it('monitors a valid config canonicalized from duplicate legacy worker rows', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-dedup-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');
    const root = teamStateRoot(cwd, 'demo-team');
    const config = canonicalizeTeamConfigWorkers({
      name: 'demo-team',
      instance_id: TEAM_INSTANCE_ID,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 2,
      max_workers: 20,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: ['1'] },
        { name: 'worker-1', index: 0, role: 'claude', assigned_tasks: [], pane_id: '%2', working_dir: cwd },
      ],
      created_at: new Date().toISOString(),
      tmux_session: 'demo-session:0',
      tmux_server_identity: mocks.tmuxServerIdentity,
      leader_pane_id: '%1',
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 2,
      team_state_root: root,
      workspace_mode: 'single',
    } as any);
    expect(config.workers).toEqual([expect.objectContaining({
      name: 'worker-1', index: 1, pane_id: '%2', assigned_tasks: ['1'],
    })]);
    await writeFile(join(root, 'config.json'), JSON.stringify(config, null, 2), 'utf-8');

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers).toHaveLength(1);
    expect(snapshot?.workers[0]?.name).toBe('worker-1');
    expect(snapshot?.workers[0]?.assignedTasks).toEqual(['1']);
  });

  it('reports provider death independently when its pane transport remains alive', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-provider-dead-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const teamRoot = teamStateRoot(cwd, 'demo-team');
    const attempt = await prepareWorkerLaunchAttempt({
      cwd,
      teamName: 'demo-team',
      workerName: 'worker-1',
      instanceId: TEAM_INSTANCE_ID,
      paneId: '%2',
      provider: 'claude',
      runtimeCliPath: '/runtime-cli.cjs',
      context: { kind: 'initial' },
    });
    const expected = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    await writeFile(attempt.ackPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_ack',
      written_at: new Date().toISOString(),
    }));
    await expect(awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 1_000, pollIntervalMs: 5 }))
      .resolves.toEqual({ ok: true });
    await writeFile(attempt.startedPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_provider_started',
      pid: 999_999,
      process_start_identity: fixtureProcessStartIdentity(),
      process_group_id: 999_999,
      written_at: new Date().toISOString(),
    }));
    await writeFile(`${attempt.startedPath}.terminal`, JSON.stringify({
      ...expected,
      kind: 'worker_launch_provider_terminal',
      outcome: 'exit',
      cleanup_verified: true,
      child_reaped: true,
      pid: 999_999,
      process_start_identity: fixtureProcessStartIdentity(),
      process_group_id: 999_999,
      written_at: new Date().toISOString(),
    }));
    const config = JSON.parse(await readFile(join(teamRoot, 'config.json'), 'utf8')) as Record<string, unknown> & {
      workers: Array<Record<string, unknown>>;
    };
    config.workers[0] = {
      ...config.workers[0],
      pane_id: '%2',
      worker_cli: 'claude',
      launch_attempt_id: attempt.attempt_id,
      launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: '/bin/echo', args: [] },
    };
    await writeFile(join(teamRoot, 'config.json'), JSON.stringify(config), 'utf8');

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]).toMatchObject({
      alive: true,
      liveness: 'alive',
      providerLiveness: 'dead',
    });
    expect(snapshot?.deadWorkers).toContain('worker-1');
    expect(snapshot?.nonReportingWorkers).not.toContain('worker-1');
  });

  /** Patches the single worker's config row and the team config of the fixture written by writeConfigAndTask. */
  async function patchTeamConfig(patch: (config: Record<string, unknown> & { workers: Array<Record<string, unknown>> }) => void): Promise<void> {
    const path = join(teamStateRoot(cwd, 'demo-team'), 'config.json');
    const config = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown> & { workers: Array<Record<string, unknown>> };
    patch(config);
    await writeFile(path, JSON.stringify(config, null, 2), 'utf-8');
  }

  it('does not report a dead provider of a sleeping team as a dead worker to reassign', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-sleep-dead-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const now = new Date().toISOString();
    await patchTeamConfig(config => {
      config.sleep = {
        phase: 'asleep', reason: 'user', owner: { pid: 4242, process_started_at: 'start-a' }, requested_at: now, updated_at: now,
      };
    });
    mocks.providerLivenessOverride = async () => 'dead';

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]?.providerLiveness).toBe('dead');
    expect(snapshot?.workers[0]?.stoppedOnPurpose).toBe(true);
    expect(snapshot?.deadWorkers).not.toContain('worker-1');
    expect(snapshot?.recommendations).not.toContain('Reassign task-1 from dead worker-1');
  });

  it('does not report a dead provider of a parked worker without a pane as a dead worker to reassign', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-parked-dead-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    await patchTeamConfig(config => {
      const worker = config.workers[0]!;
      delete worker.pane_id;
      worker.parked = {
        pane_id: '%5', reason: 'sleep', interrupted: false, parked_at: new Date().toISOString(), conversation: null,
      };
    });
    mocks.providerLivenessOverride = async () => 'dead';

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]?.stoppedOnPurpose).toBe(true);
    expect(snapshot?.deadWorkers).not.toContain('worker-1');
    expect(snapshot?.recommendations).not.toContain('Reassign task-1 from dead worker-1');
  });

  it('still reports a dead provider outside any sleep or parked record for reassignment', async () => {
    // Control for the two tests above: without sleep or parked the dead provider is reported as before.
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-plain-dead-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    mocks.providerLivenessOverride = async () => 'dead';

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]).not.toHaveProperty('stoppedOnPurpose');
    expect(snapshot?.deadWorkers).toContain('worker-1');
    expect(snapshot?.recommendations).toContain('Reassign task-1 from dead worker-1');
  });

  it('aborts a stale expected-instance cycle before mutating the replacement', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-stale-instance-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending');

    let releaseLiveness!: (value: 'alive' | 'dead' | 'unknown') => void;
    let livenessStarted!: () => void;
    const livenessGate = new Promise<'alive' | 'dead' | 'unknown'>(resolveGate => { releaseLiveness = resolveGate; });
    const scanStarted = new Promise<void>(resolveStarted => { livenessStarted = resolveStarted; });
    mocks.getWorkerLiveness.mockImplementationOnce(async () => {
      livenessStarted();
      return livenessGate;
    });

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const monitorPromise = monitorTeamV2('demo-team', cwd, TEAM_INSTANCE_ID);
    await scanStarted;

    await disposeTeamInstance(
      createTeamInstanceBinding({ teamName: 'demo-team', cwd, instanceId: TEAM_INSTANCE_ID }),
      FINAL_DISPOSAL_AUTHORIZATION,
    );
    await reserveTeamInstance({ teamName: 'demo-team', cwd, instanceId: REPLACEMENT_INSTANCE_ID });
    await writeConfigAndTask('pending', REPLACEMENT_INSTANCE_ID, false);

    releaseLiveness('alive');
    await expect(monitorPromise).rejects.toMatchObject({ code: 'team_instance_mismatch' });

    const replacementRoot = teamStateRoot(cwd, 'demo-team');
    await expect(readFile(join(replacementRoot, 'monitor-snapshot.json'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(replacementRoot, 'events.jsonl'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects an expected-instance mismatch before verdict processing or monitor writes', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-mismatched-instance-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('pending', REPLACEMENT_INSTANCE_ID);
    const teamRoot = teamStateRoot(cwd, 'demo-team');
    const config = JSON.parse(await readFile(join(teamRoot, 'config.json'), 'utf8')) as {
      workers: Array<Record<string, unknown>>;
    };
    config.workers[0] = {
      ...config.workers[0],
      output_file: join(teamRoot, 'workers', 'worker-1', 'verdict.json'),
    };
    await writeFile(join(teamRoot, 'config.json'), JSON.stringify(config), 'utf8');

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    await expect(monitorTeamV2('demo-team', cwd, TEAM_INSTANCE_ID))
      .rejects.toThrow('team_instance_mismatch');
    await expect(readFile(join(teamRoot, 'monitor-snapshot.json'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(teamRoot, 'events.jsonl'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('provider state file', () => {
    const PROVIDER_ATTEMPT_ID = 'attempt-provider-state';

    function providerRecord(state: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        schema_version: 1,
        provider: 'codex',
        source: 'hook',
        launch_attempt_id: PROVIDER_ATTEMPT_ID,
        state,
        updated_at: new Date().toISOString(),
        ...extra,
      };
    }

    // The Codex rollout of the launch attempt, in the home of the worker: HOME, which the test sets to the cwd. Each
    // payload becomes an event_msg record after the first user message, which carries the launch marker.
    async function writeCodexRollout(payloads: Array<Record<string, unknown>>): Promise<void> {
      const startedPath = absPath(cwd, TeamPaths.workerLaunchStarted('demo-team', 'worker-1', PROVIDER_ATTEMPT_ID));
      await mkdir(dirname(startedPath), { recursive: true });
      await writeFile(startedPath, JSON.stringify({
        attempt_id: PROVIDER_ATTEMPT_ID,
        written_at: new Date(Date.now() - 60_000).toISOString(),
      }), 'utf8');
      const dir = join(cwd, '.codex', 'sessions', '2026', '12', '31');
      await mkdir(dir, { recursive: true });
      const now = new Date().toISOString();
      const records = [
        { type: 'session_meta', payload: { id: 'codex-provider', cwd, timestamp: now } },
        {
          type: 'event_msg',
          timestamp: now,
          payload: { type: 'user_message', message: `[launch:${PROVIDER_ATTEMPT_ID.slice(0, 12)}] Demo task` },
        },
        ...payloads.map((payload) => ({ type: 'event_msg', timestamp: now, payload })),
      ];
      await writeFile(
        join(dir, 'rollout-2026-12-31T04-00-00-provider.jsonl'),
        records.map((record) => JSON.stringify(record)).join('\n') + '\n',
        'utf8',
      );
    }

    // One Codex worker with a launch attempt and, when given, its provider state file.
    async function monitorCodexWorker(
      prefix: string,
      capture: string,
      options: {
        state?: Record<string, unknown>;
        taskStatus?: 'pending' | 'in_progress';
        assignedTasks?: string[];
        withoutPane?: boolean;
        /** The worker's launch env: a known home, even when empty. Without it the worker has no known Codex home. */
        launchEnv?: Record<string, string>;
        /** Event payloads of a rollout the worker's conversation lives in; the monitor records it in the background. */
        rollout?: Array<Record<string, unknown>>;
      } = {},
    ) {
      cwd = await mkdtemp(join(tmpdir(), prefix));
      isolateFixtureRoot(cwd);
      await writeConfigAndTask(options.taskStatus ?? 'in_progress', TEAM_INSTANCE_ID, true, 'codex');
      const configPath = join(teamStateRoot(cwd, 'demo-team'), 'config.json');
      const config = JSON.parse(await readFile(configPath, 'utf8')) as { workers: Array<Record<string, unknown>> };
      const worker: Record<string, unknown> = { ...config.workers[0], launch_attempt_id: PROVIDER_ATTEMPT_ID };
      if (options.assignedTasks) worker.assigned_tasks = options.assignedTasks;
      if (options.withoutPane) delete worker.pane_id;
      if (options.launchEnv) worker.launch_env = options.launchEnv;
      config.workers[0] = worker;
      await writeFile(configPath, JSON.stringify(config), 'utf8');
      if (options.state) {
        await writeFile(absPath(cwd, TeamPaths.providerState('demo-team', 'worker-1')), JSON.stringify(options.state), 'utf8');
      }
      mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => (
        { stdout: args[0] === 'capture-pane' ? capture : '', stderr: '' }
      ));
      if (options.rollout) await writeCodexRollout(options.rollout);
      const { monitorTeamV2 } = await import('../runtime-v2.js');
      if (!options.rollout) return monitorTeamV2('demo-team', cwd);
      // The lookup of the rollout runs in the background: the first cycle starts it, a later cycle reads its record.
      await monitorTeamV2('demo-team', cwd);
      const recordPath = absPath(cwd, `${TeamPaths.workerDir('demo-team', 'worker-1')}/provider-session.json`);
      await vi.waitFor(() => expect(existsSync(recordPath)).toBe(true));
      return monitorTeamV2('demo-team', cwd);
    }

    it('does not flag a working Codex worker whose pane shows the prompt', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-working-', '› \n', {
        state: providerRecord('working'),
      });

      expect(snapshot?.workers[0]?.providerState).toMatchObject({ state: 'working', source: 'hook' });
      expect(snapshot?.nonReportingWorkers).toEqual([]);
    });

    it('reports a choice dialog the hook did not report as waiting', async () => {
      const snapshot = await monitorCodexWorker(
        'omc-runtime-v2-provider-choice-',
        '› 1. Yes, proceed\n  2. No, cancel\n',
        { state: providerRecord('working') },
      );

      expect(snapshot?.workers[0]?.providerState).toMatchObject({ state: 'waiting', reason: 'choice_dialog' });
      expect(snapshot?.recommendations).toContain(
        'Investigate worker-1: codex is waiting for an answer (choice_dialog); open its pane',
      );
      expect(snapshot?.nonReportingWorkers).toEqual([]);
    });

    it('keeps a worker waiting on a permission question out of the silent list', async () => {
      const snapshot = await monitorCodexWorker(
        'omc-runtime-v2-provider-permission-',
        '› 1. Yes, proceed\n  2. No, cancel\n',
        { state: providerRecord('waiting', { reason: 'permission' }) },
      );
      if (!snapshot) throw new Error('monitorTeamV2 returned no snapshot');

      expect(snapshot.nonReportingWorkers).toEqual([]);
      expect(snapshot.recommendations).toContain(
        'Investigate worker-1: codex is waiting for an answer (permission); open its pane',
      );
      const guidance = deriveTeamLeaderGuidance(buildTeamLeaderGuidanceInput(snapshot));
      expect(guidance.nextAction).not.toBe('launch-new-team');
    });

    it('names a waiting worker without a reason, even when it has no task', async () => {
      const snapshot = await monitorCodexWorker(
        'omc-runtime-v2-provider-no-task-wait-',
        '› 1. Yes, proceed\n  2. No, cancel\n',
        { state: providerRecord('waiting'), taskStatus: 'pending', assignedTasks: [] },
      );

      expect(snapshot?.recommendations).toContain('Investigate worker-1: codex is waiting for an answer; open its pane');
      expect(snapshot?.nonReportingWorkers).toEqual([]);
    });

    it('returns a waiting worker to working when its pane is busy without a dialog', async () => {
      const snapshot = await monitorCodexWorker(
        'omc-runtime-v2-provider-resumed-',
        '• Running tests (esc to interrupt)\n› \n',
        { state: providerRecord('waiting', { reason: 'permission' }) },
      );

      expect(snapshot?.workers[0]?.providerState).toMatchObject({ state: 'working' });
      expect(snapshot?.workers[0]?.providerState).not.toHaveProperty('reason');
      expect(snapshot?.recommendations).toEqual([]);
    });

    it.each([
      ['a background terminal', '› \n  1 background terminal running\n'],
      ['an interrupt hint', '• Running tests (esc to interrupt)\n› \n'],
    ])('does not flag an idle record while the pane shows %s', async (_label, capture) => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-busy-idle-', capture, {
        state: providerRecord('idle'),
      });

      expect(snapshot?.nonReportingWorkers).toEqual([]);
    });

    it('flags an idle record whose pane shows neither a prompt nor work', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-idle-quiet-', 'loose output\n', {
        state: providerRecord('idle'),
      });

      expect(snapshot?.nonReportingWorkers).toEqual(['worker-1']);
    });

    it('reports a failed turn with its reason and does not flag the silent worker', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-failed-', '› \n', {
        state: providerRecord('failed', { reason: 'usage_limit_exceeded' }),
      });

      expect(snapshot?.nonReportingWorkers).toEqual([]);
      expect(snapshot?.recommendations).toContain(
        'Investigate worker-1: the last codex turn failed (usage_limit_exceeded)',
      );
    });

    it('does not name a failed turn for a worker with no task', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-failed-no-task-', '› \n', {
        state: providerRecord('failed', { reason: 'usage_limit_exceeded' }),
        taskStatus: 'pending',
        assignedTasks: [],
      });

      expect(snapshot?.recommendations.some((line) => line.includes('turn failed'))).toBe(false);
    });

    it('treats a working record older than the stale window as unknown', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-stale-', '› \n', {
        state: providerRecord('working', { updated_at: new Date(Date.now() - 11 * 60_000).toISOString() }),
      });

      expect(snapshot?.workers[0]).not.toHaveProperty('providerState');
      expect(snapshot?.nonReportingWorkers).toEqual(['worker-1']);
    });

    it('ignores a state file written for another launch attempt', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-other-attempt-', '› \n', {
        state: providerRecord('working', { launch_attempt_id: 'attempt-earlier' }),
      });

      expect(snapshot?.workers[0]).not.toHaveProperty('providerState');
      expect(snapshot?.nonReportingWorkers).toEqual(['worker-1']);
    });

    it('reports a failed turn that only the rollout records, with no hook', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-rollout-failed-', '› \n', {
        launchEnv: {},
        rollout: [
          { type: 'task_started', turn_id: 'turn-1' },
          { type: 'task_complete', turn_id: 'turn-1', error: { codex_error_info: 'usage_limit_exceeded' } },
        ],
      });

      expect(snapshot?.workers[0]?.providerState).toMatchObject({
        state: 'failed',
        reason: 'usage_limit_exceeded',
        source: 'rollout',
      });
      expect(snapshot?.recommendations).toContain(
        'Investigate worker-1: the last codex turn failed (usage_limit_exceeded)',
      );
    });

    it('reports a choice dialog over a turn the rollout shows as running, with no hook', async () => {
      const snapshot = await monitorCodexWorker(
        'omc-runtime-v2-provider-rollout-choice-',
        '› 1. Yes, proceed\n  2. No, cancel\n',
        { launchEnv: {}, rollout: [{ type: 'task_started', turn_id: 'turn-2' }] },
      );

      expect(snapshot?.workers[0]?.providerState).toMatchObject({
        state: 'waiting',
        reason: 'choice_dialog',
        source: 'rollout',
      });
      expect(snapshot?.nonReportingWorkers).toEqual([]);
    });

    it('finds the rollout in the home the worker launched with, not the leader home', async () => {
      const savedCodexHome = process.env.CODEX_HOME;
      const leaderHome = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-leader-codex-'));
      process.env.CODEX_HOME = leaderHome;
      try {
        const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-launch-home-', '› \n', {
          launchEnv: {},
          rollout: [{ type: 'task_started', turn_id: 'turn-3' }],
        });

        expect(snapshot?.workers[0]?.providerState).toMatchObject({ state: 'working', source: 'rollout' });
      } finally {
        if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = savedCodexHome;
        await rm(leaderHome, { recursive: true, force: true });
      }
    });

    it('gives a worker without a pane no provider state', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-no-pane-', '› \n', {
        state: providerRecord('working'),
        withoutPane: true,
      });

      expect(snapshot?.workers[0]).toMatchObject({ alive: false });
      expect(snapshot?.workers[0]).not.toHaveProperty('providerState');
    });
  });

  describe('phase inference with OMC_TEAM_PHASE_STRICT_FAILURES', () => {
    const SWITCH = 'OMC_TEAM_PHASE_STRICT_FAILURES';
    let savedSwitch: string | undefined;

    beforeEach(() => {
      savedSwitch = process.env[SWITCH];
      delete process.env[SWITCH];
    });

    afterEach(() => {
      if (savedSwitch === undefined) delete process.env[SWITCH];
      else process.env[SWITCH] = savedSwitch;
    });

    const taskFile = (id: string, status: string, metadata?: Record<string, unknown>) => ({
      id,
      subject: 'Phase fixture',
      description: 'Task used to infer the team phase',
      status,
      created_at: new Date().toISOString(),
      ...(metadata ? { metadata } : {}),
    });

    const monitorPhaseWithTasks = async (prefix: string, tasks: Array<Record<string, unknown>>) => {
      cwd = await mkdtemp(join(tmpdir(), prefix));
      isolateFixtureRoot(cwd);
      await writeConfigAndTask('pending');
      const tasksDir = join(teamStateRoot(cwd, 'demo-team'), 'tasks');
      for (const task of tasks) {
        await writeFile(join(tasksDir, `${String(task.id)}.json`), JSON.stringify(task, null, 2), 'utf-8');
      }
      const { monitorTeamV2 } = await import('../runtime-v2.js');
      return monitorTeamV2('demo-team', cwd);
    };

    it('reports fixing for a failed task without the switch', async () => {
      const snapshot = await monitorPhaseWithTasks('omc-runtime-v2-phase-default-', [
        taskFile('1', 'completed'),
        taskFile('2', 'failed'),
      ]);

      expect(snapshot?.phase).toBe('fixing');
    });

    it('reports failed for a failed task with the switch set and every task terminal', async () => {
      process.env[SWITCH] = '1';
      const snapshot = await monitorPhaseWithTasks('omc-runtime-v2-phase-strict-', [
        taskFile('1', 'completed'),
        taskFile('2', 'failed'),
      ]);

      expect(snapshot?.phase).toBe('failed');
    });

    it('keeps fixing with the switch set while a blocked task is present', async () => {
      process.env[SWITCH] = '1';
      const snapshot = await monitorPhaseWithTasks('omc-runtime-v2-phase-blocked-', [
        taskFile('1', 'completed'),
        taskFile('2', 'failed'),
        taskFile('3', 'blocked'),
      ]);

      expect(snapshot?.phase).toBe('fixing');
    });

    it('ignores permanentlyFailed metadata without the switch', async () => {
      const snapshot = await monitorPhaseWithTasks('omc-runtime-v2-phase-permanent-default-', [
        taskFile('1', 'completed', { permanentlyFailed: true }),
      ]);

      expect(snapshot?.phase).toBe('completed');
    });

    it('counts permanentlyFailed metadata as failed with the switch set', async () => {
      process.env[SWITCH] = '1';
      const snapshot = await monitorPhaseWithTasks('omc-runtime-v2-phase-permanent-strict-', [
        taskFile('1', 'completed', { permanentlyFailed: true }),
      ]);

      expect(snapshot?.phase).toBe('failed');
    });
  });
});
