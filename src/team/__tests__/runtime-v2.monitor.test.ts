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
import {
  FINAL_DISPOSAL_AUTHORIZATION,
  REPLACEMENT_INSTANCE_ID,
  TEAM_INSTANCE_ID,
  createMonitorFixture,
  fixtureProcessStartIdentity,
} from './helpers/runtime-v2-monitor-fixture.js';

// Replaces the provider liveness read when set; the real read is used otherwise.
const providerLiveness = vi.hoisted(() => ({
  override: null as null | (() => Promise<'alive' | 'dead' | 'unknown'>),
}));

vi.mock('../worker-provider-liveness.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker-provider-liveness.js')>();
  return {
    ...actual,
    getWorkerProviderLiveness: (...args: Parameters<typeof actual.getWorkerProviderLiveness>) =>
      providerLiveness.override ? providerLiveness.override() : actual.getWorkerProviderLiveness(...args),
  };
});

// Replaces the Codex limit read; the module is stubbed here, so the real reader is not loaded.
const codexLimit = vi.hoisted(() => ({
  read: vi.fn(async (..._args: unknown[]): Promise<{ limited: boolean; at?: string; resetsAt?: string }> => ({ limited: false })),
}));

vi.mock('../codex-usage-limit.js', () => ({
  readCodexWorkerLimit: codexLimit.read,
}));

// Counts the calls of the real conversation resolver; the monitor's background Codex lookup is the caller under test.
const conversationResolves = vi.hoisted(() => ({ count: 0 }));

vi.mock('../worker-conversation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker-conversation.js')>();
  return {
    ...actual,
    resolveWorkerConversation: (...args: Parameters<typeof actual.resolveWorkerConversation>) => {
      conversationResolves.count += 1;
      return actual.resolveWorkerConversation(...args);
    },
  };
});

describe('monitorTeamV2 pane-based stall inference', () => {
  let cwd: string;
  const fixture = createMonitorFixture(() => cwd);
  const { mocks, isolateFixtureRoot, writeConfigAndTask } = fixture;

  beforeEach(() => {
    providerLiveness.override = null;
    conversationResolves.count = 0;
    codexLimit.read.mockClear();
    codexLimit.read.mockResolvedValue({ limited: false });
  });
  beforeEach(fixture.beforeEach);
  afterEach(fixture.afterEach);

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

  it('reads a status with a non-string state or task id as unknown for that worker, and the snapshot is still written', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-status-types-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const statusPath = absPath(cwd, TeamPaths.workerStatus('demo-team', 'worker-1'));
    await mkdir(dirname(statusPath), { recursive: true });
    await writeFile(statusPath, JSON.stringify({
      state: 42, current_task_id: 7, updated_at: new Date().toISOString(),
    }), 'utf-8');

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers.find((worker) => worker.name === 'worker-1')?.status).toEqual({ state: 'unknown', updated_at: '' });
    expect(JSON.parse(await readFile(join(teamStateRoot(cwd, 'demo-team'), 'monitor-snapshot.json'), 'utf-8')).workerStateByName)
      .toEqual({ 'worker-1': 'unknown' });
  });

  it('reads a blocked status without updated_at as blocked, and derives its blocked attention entry', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-blocked-status-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress');
    const statusPath = absPath(cwd, TeamPaths.workerStatus('demo-team', 'worker-1'));
    await mkdir(dirname(statusPath), { recursive: true });
    // The shape the worker bootstrap asks for. A null current_task_id is absent, not a type error.
    await writeFile(statusPath, JSON.stringify({
      state: 'blocked', reason: 'needs a design decision', current_task_id: null,
    }), 'utf-8');

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);
    const attention = snapshot
      ? deriveWorkerAttention(snapshot, { now: Date.now() })
      : null;

    expect(snapshot?.workers.find((worker) => worker.name === 'worker-1')?.status)
      .toEqual({ state: 'blocked', reason: 'needs a design decision', updated_at: '' });
    expect(attention).toContainEqual(expect.objectContaining({
      worker: 'worker-1', kind: 'blocked', reason: 'needs a design decision', task_ids: ['1'],
    }));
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

  const writeConversation = async (attemptId: string): Promise<void> => {
    const workerDir = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1');
    await writeFile(join(workerDir, 'provider-session.json'), JSON.stringify({
      schema_version: 1,
      provider: 'codex',
      session_id: '0198a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b',
      transcript_path: null,
      cwd,
      launch_attempt_id: attemptId,
      host_pid: null,
      source: 'hook',
      recorded_at: '2026-12-31T09:00:00.000Z',
    }), 'utf-8');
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

  it('reports a Codex usage limit with its reset time for an idle worker', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-codex-limit-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress', TEAM_INSTANCE_ID, true, 'codex');
    await setWorkerLaunchAttempt('attempt-a');
    await writeConversation('attempt-a');
    codexLimit.read.mockResolvedValue({
      limited: true,
      at: '2026-12-31T10:00:00.000Z',
      resetsAt: '2026-12-31T12:00:00.000Z',
    });

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]?.providerFailure).toEqual({
      error: 'rate_limit',
      at: '2026-12-31T10:00:00.000Z',
      launch_attempt_id: 'attempt-a',
      resetsAt: '2026-12-31T12:00:00.000Z',
    });
  });

  it('reports a Codex usage limit with a null reset time when the reset time is unknown', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-codex-limit-unknown-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress', TEAM_INSTANCE_ID, true, 'codex');
    await setWorkerLaunchAttempt('attempt-a');
    await writeConversation('attempt-a');
    codexLimit.read.mockResolvedValue({ limited: true, at: '2026-12-31T10:00:00.000Z' });

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]?.providerFailure).toEqual({
      error: 'rate_limit',
      at: '2026-12-31T10:00:00.000Z',
      launch_attempt_id: 'attempt-a',
      resetsAt: null,
    });
  });

  it.each([
    ['no conversation recorded', null],
    ['a conversation of an earlier launch attempt', 'attempt-earlier'],
  ])('does not read the Codex limit with %s', async (_label, recordedAttempt) => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-codex-limit-unrecorded-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress', TEAM_INSTANCE_ID, true, 'codex');
    await setWorkerLaunchAttempt('attempt-a');
    if (recordedAttempt !== null) await writeConversation(recordedAttempt);
    codexLimit.read.mockResolvedValue({ limited: true, at: '2026-12-31T10:00:00.000Z' });

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(codexLimit.read).not.toHaveBeenCalled();
    expect(snapshot?.workers[0]?.providerFailure).toBeUndefined();
  });

  it('does not read the Codex limit of an ACP worker, whose session is not a Codex rollout', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-codex-limit-acp-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress', TEAM_INSTANCE_ID, true, 'codex');
    await setWorkerLaunchAttempt('attempt-a');
    const configPath = join(teamStateRoot(cwd, 'demo-team'), 'config.json');
    const config = JSON.parse(await readFile(configPath, 'utf-8'));
    config.workers[0].launch_descriptor = {
      schema_version: 1,
      provider: 'codex',
      model: null,
      binary: process.execPath,
      args: ['/runtime-cli.cjs', '--acp-worker', '--provider', 'codex', '--origin', 'user', '--', '/usr/bin/codex'],
      transport: 'acp',
    };
    await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8');
    await writeConversation('attempt-a');
    codexLimit.read.mockResolvedValue({ limited: true, at: '2026-12-31T10:00:00.000Z' });

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(codexLimit.read).not.toHaveBeenCalled();
    expect(snapshot?.workers[0]?.providerFailure).toBeUndefined();
  });

  it('keeps the snapshot when the Codex limit read fails', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-codex-limit-failed-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress', TEAM_INSTANCE_ID, true, 'codex');
    await setWorkerLaunchAttempt('attempt-a');
    await writeConversation('attempt-a');
    codexLimit.read.mockRejectedValue(new Error('rollout unreadable'));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(codexLimit.read).toHaveBeenCalledTimes(1);
    expect(snapshot?.workers[0]).toMatchObject({ name: 'worker-1' });
    expect(snapshot?.workers[0]?.providerFailure).toBeUndefined();
  });

  it('does not read the Codex limit while the pane shows the worker busy', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-codex-limit-busy-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress', TEAM_INSTANCE_ID, true, 'codex');
    codexLimit.read.mockResolvedValue({
      limited: true,
      at: '2026-12-31T10:00:00.000Z',
      resetsAt: '2026-12-31T12:00:00.000Z',
    });
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => (
      { stdout: args[0] === 'capture-pane' ? '· Thinking…\n> \n' : '', stderr: '' }
    ));

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]?.paneState).toBe('busy');
    expect(snapshot?.workers[0]?.providerFailure).toBeUndefined();
    expect(codexLimit.read).not.toHaveBeenCalled();
  });

  it('does not read the Codex limit for a Claude worker', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-monitor-codex-limit-claude-'));
    isolateFixtureRoot(cwd);
    await writeConfigAndTask('in_progress', TEAM_INSTANCE_ID, true, 'claude');
    codexLimit.read.mockResolvedValue({
      limited: true,
      at: '2026-12-31T10:00:00.000Z',
      resetsAt: '2026-12-31T12:00:00.000Z',
    });

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    const snapshot = await monitorTeamV2('demo-team', cwd);

    expect(snapshot?.workers[0]?.providerFailure).toBeUndefined();
    expect(codexLimit.read).not.toHaveBeenCalled();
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
      key: 'provider_error:worker-1:rate_limit:2026-12-31T10:00:00.000Z',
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
    providerLiveness.override = async () => 'dead';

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
    providerLiveness.override = async () => 'dead';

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
    providerLiveness.override = async () => 'dead';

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
        /** The worker's launch descriptor, as the launch recorded it. */
        launchDescriptor?: Record<string, unknown>;
        /** Event payloads of a rollout the worker's conversation lives in; the monitor records it in the background. */
        rollout?: Array<Record<string, unknown>>;
        /** The task is completed, the worker still assigned to it. */
        taskCompleted?: boolean;
        /** The team is asleep, so the worker is stopped on purpose. */
        sleeping?: boolean;
        /** The provider reads as dead: the monitor must not look up the worker's conversation. */
        providerDead?: boolean;
      } = {},
    ) {
      cwd = await mkdtemp(join(tmpdir(), prefix));
      isolateFixtureRoot(cwd);
      await writeConfigAndTask(options.taskStatus ?? 'in_progress', TEAM_INSTANCE_ID, true, 'codex');
      if (options.taskCompleted) {
        await writeFile(join(teamStateRoot(cwd, 'demo-team'), 'tasks', '1.json'), JSON.stringify({
          id: '1',
          subject: 'Demo task',
          description: 'Finished',
          status: 'completed',
          owner: 'worker-1',
          created_at: new Date().toISOString(),
        }), 'utf-8');
      }
      const configPath = join(teamStateRoot(cwd, 'demo-team'), 'config.json');
      const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown> & { workers: Array<Record<string, unknown>> };
      const worker: Record<string, unknown> = { ...config.workers[0], launch_attempt_id: PROVIDER_ATTEMPT_ID };
      if (options.assignedTasks) worker.assigned_tasks = options.assignedTasks;
      if (options.withoutPane) delete worker.pane_id;
      if (options.launchEnv) worker.launch_env = options.launchEnv;
      if (options.launchDescriptor) worker.launch_descriptor = options.launchDescriptor;
      config.workers[0] = worker;
      if (options.sleeping) {
        const now = new Date().toISOString();
        config.sleep = {
          phase: 'asleep', reason: 'user', owner: { pid: 4242, process_started_at: 'start-a' }, requested_at: now, updated_at: now,
        };
      }
      await writeFile(configPath, JSON.stringify(config), 'utf8');
      if (options.state) {
        await writeFile(absPath(cwd, TeamPaths.providerState('demo-team', 'worker-1')), JSON.stringify(options.state), 'utf8');
      }
      mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => (
        { stdout: args[0] === 'capture-pane' ? capture : '', stderr: '' }
      ));
      if (options.providerDead) providerLiveness.override = async () => 'dead';
      if (options.rollout) await writeCodexRollout(options.rollout);
      const { monitorTeamV2 } = await import('../runtime-v2.js');
      if (!options.rollout) return monitorTeamV2('demo-team', cwd);
      // The lookup of the rollout runs in the background: the first cycle starts it, a later cycle reads its record.
      await monitorTeamV2('demo-team', cwd);
      const recordPath = absPath(cwd, `${TeamPaths.workerDir('demo-team', 'worker-1')}/provider-session.json`);
      if (options.providerDead) {
        // The lookup of a dead worker is never started; a bounded wait lets a started lookup finish before the check.
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(existsSync(recordPath)).toBe(false);
      } else {
        await vi.waitFor(() => expect(existsSync(recordPath)).toBe(true));
      }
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

    it('flags an idle record whose pane shows neither a prompt nor work, and names the screen unknown rather than idle at prompt', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-idle-quiet-', 'loose output\n', {
        state: providerRecord('idle'),
      });

      expect(snapshot?.nonReportingWorkers).toEqual(['worker-1']);
      expect(snapshot?.recommendations).toContain(
        'Investigate worker-1: assigned work but no work-start evidence; pane is screen unknown',
      );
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

    it('does not name a failed turn that worker_stopped records while the task is open', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-stopped-', '› \n', {
        state: providerRecord('failed', { reason: 'worker_stopped' }),
      });
      const attention = snapshot ? deriveWorkerAttention(snapshot) : null;

      expect(snapshot?.workers[0]?.providerState).toMatchObject({ state: 'failed', reason: 'worker_stopped' });
      expect(snapshot?.recommendations.some((line) => line.includes('turn failed'))).toBe(false);
      expect(attention?.map((entry) => entry.kind) ?? []).not.toContain('provider_error');
    });

    it('does not name a failed turn that worker_stopped records once the task is completed', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-stopped-done-', '› \n', {
        state: providerRecord('failed', { reason: 'worker_stopped' }),
        taskCompleted: true,
      });

      expect(snapshot?.workers[0]?.providerState).toMatchObject({ state: 'failed', reason: 'worker_stopped' });
      expect(snapshot?.recommendations.some((line) => line.includes('turn failed'))).toBe(false);
    });

    it('does not name a failed turn that worker_stopped records for a worker stopped on purpose', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-stopped-sleep-', '› \n', {
        state: providerRecord('failed', { reason: 'worker_stopped' }),
        sleeping: true,
      });

      expect(snapshot?.workers[0]?.stoppedOnPurpose).toBe(true);
      expect(snapshot?.workers[0]?.providerState).toMatchObject({ state: 'failed', reason: 'worker_stopped' });
      expect(snapshot?.recommendations.some((line) => line.includes('turn failed'))).toBe(false);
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

    it('records the rollout conversation of a live Codex worker', async () => {
      await monitorCodexWorker('omc-runtime-v2-conversation-live-', '› \n', {
        launchEnv: {},
        rollout: [{ type: 'task_started', turn_id: 'turn-live' }],
      });

      const record = JSON.parse(await readFile(
        absPath(cwd, `${TeamPaths.workerDir('demo-team', 'worker-1')}/provider-session.json`),
        'utf8',
      )) as Record<string, unknown>;
      expect(record).toMatchObject({
        provider: 'codex',
        session_id: 'codex-provider',
        launch_attempt_id: PROVIDER_ATTEMPT_ID,
        source: 'rollout',
      });
    });

    it('does not look up the conversation of a dead Codex worker', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-conversation-dead-', '› \n', {
        launchEnv: {},
        providerDead: true,
        rollout: [{ type: 'task_started', turn_id: 'turn-dead' }],
      });

      expect(snapshot?.workers[0]?.providerLiveness).toBe('dead');
      expect(snapshot?.deadWorkers).toContain('worker-1');
    });

    it('gives a worker without a pane no provider state', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-no-pane-', '› \n', {
        state: providerRecord('working'),
        withoutPane: true,
      });

      expect(snapshot?.workers[0]).toMatchObject({ alive: false });
      expect(snapshot?.workers[0]).not.toHaveProperty('providerState');
    });

    it('reads the state of an ACP worker and starts no Codex conversation lookup for it', async () => {
      const snapshot = await monitorCodexWorker('omc-runtime-v2-provider-acp-lookup-', '› \n', {
        state: providerRecord('idle', { source: 'acp' }),
        launchEnv: {},
        launchDescriptor: {
          schema_version: 1,
          provider: 'codex',
          model: null,
          binary: process.execPath,
          args: ['/runtime-cli.cjs', '--acp-worker', '--provider', 'codex', '--origin', 'user', '--', '/usr/bin/codex'],
          transport: 'acp',
        },
      });
      // The lookup runs in the background: give a started one time to call the resolver.
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(snapshot?.workers[0]?.providerState).toMatchObject({ state: 'idle', source: 'acp' });
      expect(conversationResolves.count).toBe(0);
    });

    it('starts the Codex conversation lookup for a hook-reported worker without a launch descriptor', async () => {
      await monitorCodexWorker('omc-runtime-v2-provider-hook-lookup-', '› \n', {
        state: providerRecord('idle'),
        launchEnv: {},
      });

      await vi.waitFor(() => expect(conversationResolves.count).toBe(1));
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
