import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamSnapshotV2 } from '../../../team/runtime-v2.js';
import type { TeamTask } from '../../../team/types.js';

const runtimeV2Mocks = vi.hoisted(() => ({
  isRuntimeV2Enabled: vi.fn(() => true),
  monitorTeamV2: vi.fn(),
}));

const monitorMocks = vi.hoisted(() => ({
  readTeamConfig: vi.fn(async () => ({
    instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  })),
}));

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
});
