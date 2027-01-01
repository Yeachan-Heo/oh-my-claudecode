import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderStateRecord } from '../../../team/provider-state.js';
import type { TeamSnapshotV2 } from '../../../team/runtime-v2.js';
import type { RemoteLinkRecord } from '../../../team/remote-link.js';
import type { TeamConfig, TeamTask, WorkerInfo } from '../../../team/types.js';

const runtimeV2Mocks = vi.hoisted(() => ({
  isRuntimeV2Enabled: vi.fn(() => true),
  monitorTeamV2: vi.fn(),
}));

const monitorMocks = vi.hoisted(() => ({
  readTeamConfig: vi.fn(async (): Promise<Partial<TeamConfig> | null> => ({
    instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  })),
}));

const remoteLinkMocks = vi.hoisted(() => ({
  readRemoteLink: vi.fn(async (): Promise<RemoteLinkRecord | null> => null),
}));

vi.mock('../../../team/remote-link.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/remote-link.js')>();
  return {
    ...actual,
    readRemoteLink: remoteLinkMocks.readRemoteLink,
  };
});

vi.mock('../../../team/runtime-v2.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/runtime-v2.js')>();
  return {
    ...actual,
    isRuntimeV2Enabled: runtimeV2Mocks.isRuntimeV2Enabled,
    monitorTeamV2: runtimeV2Mocks.monitorTeamV2,
  };
});

vi.mock('../../../team/monitor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/monitor.js')>();
  return {
    ...actual,
    readTeamConfig: monitorMocks.readTeamConfig,
  };
});

const redriveMocks = vi.hoisted(() => ({
  redriveMailboxNotifications: vi.fn(async () => ({ attempted: 0, notified: 0 })),
}));

vi.mock('../../../team/mailbox-redrive.js', () => ({
  redriveMailboxNotifications: redriveMocks.redriveMailboxNotifications,
}));

const unreadMocks = vi.hoisted(() => ({
  describeUnreadMail: vi.fn(async (): Promise<string[]> => []),
}));

vi.mock('../../../team/mailbox-unread.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/mailbox-unread.js')>();
  return {
    ...actual,
    describeUnreadMail: unreadMocks.describeUnreadMail,
  };
});

type SnapshotWorker = TeamSnapshotV2['workers'][number];

const NOW = Date.now();
const minutesAgo = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

function worker(overrides: Partial<SnapshotWorker> & Pick<SnapshotWorker, 'name'>): SnapshotWorker {
  return {
    alive: true,
    liveness: 'alive',
    providerLiveness: 'alive',
    status: { state: 'working', updated_at: minutesAgo(1) },
    heartbeat: null,
    assignedTasks: [],
    turnsWithoutProgress: 0,
    unchangedSince: minutesAgo(1),
    ...overrides,
  };
}

function workerInfo(name: string): WorkerInfo {
  return { name, index: 1, role: 'executor', assigned_tasks: [] };
}

function providerState(overrides: Partial<ProviderStateRecord>): ProviderStateRecord {
  return {
    schema_version: 1,
    provider: 'codex',
    source: 'hook',
    launch_attempt_id: 'attempt-1',
    state: 'working',
    updated_at: minutesAgo(2),
    ...overrides,
  };
}

function task(id: string, status: TeamTask['status'], extra: Partial<TeamTask> = {}): TeamTask {
  return { id, subject: `task ${id}`, description: '', status, created_at: minutesAgo(120), ...extra };
}

function snapshotOf(workers: SnapshotWorker[], items: TeamTask[]): TeamSnapshotV2 {
  const count = (status: TeamTask['status']) => items.filter((item) => item.status === status).length;
  return {
    teamName: 'fix-the-bug',
    phase: 'executing',
    workers,
    tasks: {
      total: items.length,
      pending: count('pending'),
      blocked: count('blocked'),
      in_progress: count('in_progress'),
      completed: count('completed'),
      failed: count('failed'),
      items,
    },
    allTasksTerminal: false,
    deadWorkers: [],
    nonReportingWorkers: [],
    recommendations: [],
    performance: { list_tasks_ms: 0, worker_scan_ms: 0, total_ms: 0, updated_at: minutesAgo(0) },
  };
}

describe('teamCommand status attention lines', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    runtimeV2Mocks.isRuntimeV2Enabled.mockReturnValue(true);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    vi.clearAllMocks();
    process.exitCode = 0;
  });

  it('prints one attention line per worker that needs action, right after the tasks line', async () => {
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [
        worker({
          name: 'worker-1',
          alive: false,
          liveness: 'dead',
          providerLiveness: 'dead',
          unchangedSince: minutesAgo(5),
          assignedTasks: ['1'],
        }),
        worker({
          name: 'worker-2',
          status: { state: 'blocked', reason: 'needs API decision', updated_at: minutesAgo(5) },
          assignedTasks: ['2'],
        }),
        worker({ name: 'worker-3', assignedTasks: ['3'] }),
      ],
      [
        task('1', 'in_progress', { owner: 'worker-1' }),
        task('2', 'in_progress', { owner: 'worker-2' }),
        task('3', 'in_progress', { owner: 'worker-3' }),
      ],
    ));
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    const lines = logSpy.mock.calls.flat() as string[];
    const attention = lines.filter((line) => line.startsWith('attention '));
    expect(attention).toHaveLength(2);
    expect(attention[0]).toMatch(/^attention worker=worker-1 kind=dead tasks=1 /);
    expect(attention[1]).toMatch(/^attention worker=worker-2 kind=blocked tasks=1 /);
    expect(attention[1]).toContain('reason="needs API decision"');

    const tasksIndex = lines.findIndex((line) => line.startsWith('tasks: total='));
    const nextActionIndex = lines.findIndex((line) => line.startsWith('leader_next_action='));
    const firstAttentionIndex = lines.indexOf(attention[0]);
    expect(tasksIndex).toBeLessThan(firstAttentionIndex);
    expect(firstAttentionIndex).toBeLessThan(nextActionIndex);
  });

  it('prints attention for an unowned pending task listed in assignedTasks, not for unassigned ones', async () => {
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [
        worker({
          name: 'worker-1',
          alive: false,
          liveness: 'dead',
          providerLiveness: 'dead',
          unchangedSince: minutesAgo(5),
          assignedTasks: ['1'],
        }),
        worker({
          name: 'worker-2',
          alive: false,
          liveness: 'dead',
          providerLiveness: 'dead',
          unchangedSince: minutesAgo(5),
          assignedTasks: [],
        }),
      ],
      [task('1', 'pending')],
    ));
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    const attention = (logSpy.mock.calls.flat() as string[]).filter((line) => line.startsWith('attention '));
    expect(attention).toHaveLength(1);
    expect(attention[0]).toMatch(/^attention worker=worker-1 kind=dead tasks=1 /);
  });

  it('prints no attention line when every worker is working', async () => {
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'] })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    ));
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    expect((logSpy.mock.calls.flat() as string[]).filter((line) => line.startsWith('attention '))).toEqual([]);
  });

  it('prints a provider_state line right after its worker line, with the reason', async () => {
    const updatedAt = minutesAgo(2);
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [
        worker({
          name: 'worker-1',
          providerState: providerState({ state: 'waiting', reason: 'permission', updated_at: updatedAt }),
          assignedTasks: ['1'],
        }),
        worker({ name: 'worker-2', assignedTasks: ['2'] }),
      ],
      [
        task('1', 'in_progress', { owner: 'worker-1' }),
        task('2', 'in_progress', { owner: 'worker-2' }),
      ],
    ));
    monitorMocks.readTeamConfig.mockResolvedValueOnce({
      instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      workers: [workerInfo('worker-1'), workerInfo('worker-2')],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    const lines = logSpy.mock.calls.flat() as string[];
    const workerIndex = lines.findIndex((line) => line.startsWith('worker=worker-1 '));
    expect(lines[workerIndex + 1]).toBe(
      `provider_state worker=worker-1 state=waiting source=hook reason=permission updated_at=${updatedAt}`,
    );
    expect(lines[workerIndex + 2]).toMatch(/^worker=worker-2 /);
    expect(lines.filter((line) => line.startsWith('provider_state '))).toHaveLength(1);
  });

  it('prints reason=n/a when the provider state gives no reason', async () => {
    const updatedAt = minutesAgo(2);
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [worker({
        name: 'worker-1',
        providerState: providerState({ state: 'working', updated_at: updatedAt }),
        assignedTasks: ['1'],
      })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    ));
    monitorMocks.readTeamConfig.mockResolvedValueOnce({
      instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      workers: [workerInfo('worker-1')],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    const lines = logSpy.mock.calls.flat() as string[];
    expect(lines.filter((line) => line.startsWith('provider_state '))).toEqual([
      `provider_state worker=worker-1 state=working source=hook reason=n/a updated_at=${updatedAt}`,
    ]);
  });

  it('prints no provider_state line for a worker without provider state', async () => {
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'] })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    ));
    monitorMocks.readTeamConfig.mockResolvedValueOnce({
      instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      workers: [workerInfo('worker-1')],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    const lines = logSpy.mock.calls.flat() as string[];
    expect(lines.some((line) => line.startsWith('worker=worker-1 '))).toBe(true);
    expect(lines.filter((line) => line.startsWith('provider_state '))).toEqual([]);
  });

  it('prints a mail_retry line before the leader line when a mail retry was attempted', async () => {
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'] })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    ));
    redriveMocks.redriveMailboxNotifications.mockResolvedValueOnce({ attempted: 1, notified: 1 });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    expect(redriveMocks.redriveMailboxNotifications).toHaveBeenCalledWith('fix-the-bug', expect.any(String));
    const lines = logSpy.mock.calls.flat() as string[];
    const mailIndex = lines.indexOf('mail_retry attempted=1 notified=1');
    expect(mailIndex).toBeGreaterThanOrEqual(0);
    expect(mailIndex).toBeLessThan(lines.findIndex((line) => line.startsWith('leader_next_action=')));
  });

  it('prints no mail_retry line when no mail was retried', async () => {
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'] })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    ));
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    const lines = logSpy.mock.calls.flat() as string[];
    expect(lines.some((line) => line.startsWith('mail_retry '))).toBe(false);
    expect(lines.some((line) => line.startsWith('leader_next_action='))).toBe(true);
  });

  it('keeps the status output when the mail retry fails', async () => {
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'] })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    ));
    redriveMocks.redriveMailboxNotifications.mockRejectedValueOnce(new Error('redrive failed'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { teamCommand } = await import('../team.js');

      await teamCommand(['status', 'fix-the-bug']);

      const lines = logSpy.mock.calls.flat() as string[];
      expect(lines.some((line) => line.startsWith('tasks: total='))).toBe(true);
      expect(lines.some((line) => line.startsWith('leader_next_action='))).toBe(true);
      expect(lines.some((line) => line.startsWith('mail_retry '))).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('redrive failed'));
      expect(process.exitCode).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('prints the unread mail lines after mail_retry and before the leader line', async () => {
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'] })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    ));
    redriveMocks.redriveMailboxNotifications.mockResolvedValueOnce({ attempted: 1, notified: 1 });
    unreadMocks.describeUnreadMail.mockResolvedValueOnce([
      'unread worker=worker-1 age=12m from=leader-fixed message_id=m1 reason="the pane is in copy mode (pane_in_copy_mode)" text="hello"',
      'leader_unread reports=1 questions=0 oldest=1h',
    ]);
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    expect(unreadMocks.describeUnreadMail).toHaveBeenCalledWith('fix-the-bug', expect.any(String), expect.any(Number));
    const lines = logSpy.mock.calls.flat() as string[];
    const mailIndex = lines.indexOf('mail_retry attempted=1 notified=1');
    const unreadIndex = lines.findIndex((line) => line.startsWith('unread worker=worker-1 '));
    const leaderUnreadIndex = lines.findIndex((line) => line.startsWith('leader_unread '));
    const nextActionIndex = lines.findIndex((line) => line.startsWith('leader_next_action='));
    expect(mailIndex).toBeGreaterThanOrEqual(0);
    expect(mailIndex).toBeLessThan(unreadIndex);
    expect(unreadIndex).toBeLessThan(leaderUnreadIndex);
    expect(leaderUnreadIndex).toBeLessThan(nextActionIndex);
  });

  it('keeps the status output when reading the unread mail fails', async () => {
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'] })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    ));
    unreadMocks.describeUnreadMail.mockRejectedValueOnce(new Error('unread read failed'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { teamCommand } = await import('../team.js');

      await teamCommand(['status', 'fix-the-bug']);

      const lines = logSpy.mock.calls.flat() as string[];
      expect(lines.some((line) => line.startsWith('tasks: total='))).toBe(true);
      expect(lines.some((line) => line.startsWith('leader_next_action='))).toBe(true);
      expect(lines.some((line) => line.startsWith('unread ') || line.startsWith('leader_unread '))).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('unread read failed'));
      expect(process.exitCode).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('prints the link of a remote worker after its worker line, with the local time of the state', async () => {
    const since = new Date(2027, 0, 1, 12, 3).toISOString();
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [worker({ name: 'worker-2', assignedTasks: ['2'] })],
      [task('2', 'in_progress', { owner: 'worker-2' })],
    ));
    monitorMocks.readTeamConfig.mockResolvedValueOnce({
      instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      workers: [workerInfo('worker-2')],
    });
    remoteLinkMocks.readRemoteLink.mockResolvedValueOnce({
      host: 'build',
      state: 'reconnecting',
      since,
      launch_attempt_id: 'attempt-1',
      fetched_head: null,
      last_error: null,
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    const lines = logSpy.mock.calls.flat() as string[];
    const workerIndex = lines.findIndex((line) => line.startsWith('worker=worker-2 '));
    expect(lines[workerIndex + 1]).toBe('worker-2 @build: reconnecting since 12:03');
  });

  it('prints no link line for a worker that has no remote link', async () => {
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'] })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    ));
    monitorMocks.readTeamConfig.mockResolvedValueOnce({
      instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      workers: [workerInfo('worker-1')],
    });
    const { teamCommand } = await import('../team.js');

    await teamCommand(['status', 'fix-the-bug']);

    expect(remoteLinkMocks.readRemoteLink).toHaveBeenCalledWith('fix-the-bug', 'worker-1', expect.any(String));
    expect((logSpy.mock.calls.flat() as string[]).some((line) => /^worker-1 @/.test(line))).toBe(false);
  });
});
