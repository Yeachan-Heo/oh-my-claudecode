import { describe, expect, it } from 'vitest';
import { collectResources, type ResourceSources, type WorkerProviderProcess } from '../collect.js';
import type { ProcessRow } from '../../../platform/process-table.js';
import type { LocalTeam } from '../../../team/local-teams.js';
import type { TeamConfig, TeamTask, WorkerInfo } from '../../../team/types.js';
import type { WorkerLaunchAttempt } from '../../../team/worker-launch-ack.js';
import type { ListedSession } from '../../session-diagnosis/collect.js';

type ProcessTable = Map<number, ProcessRow>;

interface Fixture {
  teams: LocalTeam[];
  tasks: TeamTask[];
  /** Provider process per worker name. */
  procs: Partial<Record<string, WorkerProviderProcess>>;
  /** Start identity per live PID. */
  identities: Partial<Record<number, string>>;
  listing: { sessions: ListedSession[] } | { error: string };
  first: ProcessTable | null;
  second: ProcessTable | null;
}

function row(pid: number, ppid: number, rssKb: number): ProcessRow {
  return { pid, ppid, rssKb, cpuSeconds: 0, childCpuSeconds: null, ageSeconds: 0, command: `p${pid}` };
}

function table(...rows: ProcessRow[]): ProcessTable {
  return new Map(rows.map((r): [number, ProcessRow] => [r.pid, r]));
}

function worker(overrides: Partial<WorkerInfo> & { name: string }): WorkerInfo {
  return {
    index: 1,
    role: 'executor',
    assigned_tasks: [],
    worker_cli: 'codex',
    pane_id: '%3',
    launch_attempt_id: 'att-1',
    ...overrides,
  };
}

function team(workers: WorkerInfo[]): LocalTeam {
  return {
    instance_id: 'inst-1',
    team_name: 'alpha',
    cwd: '/repo',
    team_state_root: '/repo/.omc/team/alpha',
    created_at: '2026-12-31T00:00:00.000Z',
    config: { workers } as TeamConfig,
  };
}

function inProgress(owner: string, subject: string): TeamTask {
  return { id: '1', subject, description: '', status: 'in_progress', owner, created_at: '2026-12-31T00:00:00.000Z' };
}

/** The sources a collection reads, all in memory. `sleeps` records each sample interval. */
function sourcesOf(f: Fixture, sleeps: number[]): ResourceSources {
  let reads = 0;
  return {
    listTeams: async () => f.teams,
    listTasks: async () => f.tasks,
    loadAttempt: async (lookup) => ({ worker_name: lookup.workerName }) as WorkerLaunchAttempt,
    readProviderProcess: async (attempt) => f.procs[attempt.worker_name] ?? null,
    listSessions: () => f.listing,
    readTable: async () => (reads++ === 0 ? f.first : f.second),
    startIdentityOf: (pid) => f.identities[pid] ?? null,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
}

function collect(overrides: Partial<Fixture>) {
  const fixture: Fixture = {
    teams: [],
    tasks: [],
    procs: {},
    identities: {},
    listing: { sessions: [] },
    first: new Map(),
    second: new Map(),
    ...overrides,
  };
  const sleeps: number[] = [];
  return collectResources(sourcesOf(fixture, sleeps)).then((report) => ({ report, sleeps }));
}

describe('collectResources', () => {
  it('lists the worker with the larger tree first, with its task and worktree, and measures CPU between two samples', async () => {
    const processes = table(
      row(20, 1, 50_000),
      row(21, 20, 50_000),
      row(30, 1, 800_000),
      row(31, 30, 100_000),
    );
    // PID 31 uses 2 s of CPU between the samples; no other PID does.
    const later = table(
      row(20, 1, 50_000),
      row(21, 20, 50_000),
      row(30, 1, 800_000),
      { ...row(31, 30, 100_000), cpuSeconds: 2 },
    );
    const { report, sleeps } = await collect({
      teams: [team([worker({ name: 'w1', worktree_path: '/repo/wt/w1' })])],
      tasks: [inProgress('w1', 'Fix login')],
      procs: { w1: { pid: 30, process_start_identity: 'ticks:30' } },
      identities: { 30: 'ticks:30' },
      listing: { sessions: [{ pid: 20, sessionId: 'abc', name: 'review', cwd: '/repo' }] },
      first: processes,
      second: later,
    });

    expect(sleeps).toEqual([500]);
    expect(report.sessionsError).toBeNull();
    expect(report.rows).toHaveLength(2);
    expect(report.rows[0]).toMatchObject({
      pid: 30,
      agent: { kind: 'worker', team: 'alpha', worker: 'w1', provider: 'codex' },
      task: 'Fix login',
      directory: '/repo/wt/w1',
      processes: 2,
      rssKb: 900_000,
    });
    expect(report.rows[1]).toMatchObject({
      pid: 20,
      agent: { kind: 'session', name: 'review', sessionId: 'abc' },
      task: null,
      directory: '/repo',
      processes: 2,
      rssKb: 100_000,
    });
    expect(report.rows[0].cpuPercent).toBeGreaterThan(0);
    expect(report.rows[1].cpuPercent).toBe(0);
  });

  it('gives a session under a worker no row of its own; its processes count for the worker', async () => {
    const processes = table(row(10, 1, 1_000), row(11, 10, 2_000), row(12, 11, 3_000));
    const { report } = await collect({
      teams: [team([worker({ name: 'w1' })])],
      procs: { w1: { pid: 10, process_start_identity: 'ticks:10' } },
      identities: { 10: 'ticks:10' },
      // Pid 10 is the worker itself, pid 11 runs under it.
      listing: { sessions: [{ pid: 10 }, { pid: 11, sessionId: 's1' }] },
      first: processes,
      second: processes,
    });

    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ pid: 10, processes: 3, rssKb: 6_000 });
  });

  it('lists a worker whose start identity differs as unknown, with no data of the process now at its PID', async () => {
    const processes = table(row(40, 1, 999_000));
    const { report } = await collect({
      teams: [team([worker({ name: 'w1' })])],
      procs: { w1: { pid: 40, process_start_identity: 'ticks:7' } },
      identities: { 40: 'ticks:9' },
      first: processes,
      second: processes,
    });

    expect(report.rows).toEqual([
      {
        pid: null,
        agent: { kind: 'worker', team: 'alpha', worker: 'w1', provider: 'codex' },
        task: null,
        directory: '/repo',
        processes: null,
        rssKb: null,
        cpuPercent: null,
        reason: 'process not confirmed',
      },
    ]);
  });

  it('sorts an equal memory tie by CPU', async () => {
    const { report } = await collect({
      listing: { sessions: [{ pid: 20 }, { pid: 40 }] },
      first: table(row(20, 1, 50_000), row(40, 1, 50_000)),
      second: table(row(20, 1, 50_000), { ...row(40, 1, 50_000), cpuSeconds: 2 }),
    });

    expect(report.rows.map((r) => r.pid)).toEqual([40, 20]);
  });

  it('gives no row to a parked worker without a pane', async () => {
    const processes = table(row(50, 1, 1_000));
    const { report } = await collect({
      teams: [
        team([
          worker({
            name: 'w1',
            pane_id: undefined,
            parked: {
              pane_id: '%3',
              reason: 'sleep',
              interrupted: false,
              parked_at: '2026-12-31T00:00:00.000Z',
              conversation: null,
            },
          }),
        ]),
      ],
      first: processes,
      second: processes,
    });

    expect(report.rows).toEqual([]);
  });

  it('reports the process table as unavailable when it cannot be read, and samples nothing', async () => {
    const { report, sleeps } = await collect({
      teams: [team([worker({ name: 'w1' })])],
      procs: { w1: { pid: 10, process_start_identity: 'ticks:10' } },
      identities: { 10: 'ticks:10' },
      first: null,
    });

    expect(report).toEqual({ rows: [], sessionsError: null, processTableAvailable: false });
    expect(sleeps).toEqual([]);
  });

  it('reports why sessions cannot be listed and still lists the workers', async () => {
    const processes = table(row(10, 1, 1_000));
    const { report } = await collect({
      teams: [team([worker({ name: 'w1' })])],
      procs: { w1: { pid: 10, process_start_identity: 'ticks:10' } },
      identities: { 10: 'ticks:10' },
      listing: { error: 'x' },
      first: processes,
      second: processes,
    });

    expect(report.sessionsError).toBe('x');
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ pid: 10, processes: 1, rssKb: 1_000 });
  });
});
