import { describe, expect, it, vi } from 'vitest';
import type { OwnedProcess } from '../../../../scripts/lib/owned-processes.mjs';
import type { ProcessRow } from '../../../platform/process-table.js';
import type { LocalTeam } from '../../../team/local-teams.js';
import type { TeamLeaderReaders } from '../../../team/team-leader.js';
import type { TeamConfig, TeamLeaderProcess, TeamTask, WorkerInfo, WorkerParked, WorkerStatus } from '../../../team/types.js';
import { assessLeader, assessOwned, assessTeams, confirmTeamIdle, type AssessDeps, type WorkerLaunch } from '../assess.js';
import { listClaudeSessions } from '../collect.js';

// A Claude Code pane with an empty input box: the agent waits for input.
const IDLE_SCREEN = ['⏺ Done.', '', '─'.repeat(40), '❯ ', '─'.repeat(40), '  ? for shortcuts'].join('\n');
// A choice dialog with its focus on "1. Yes" and the Esc footer: the reply would answer it.
const CHOICE_SCREEN = ['Do you want to make this edit to notes.md?', '❯ 1. Yes', '  2. No', '', 'Esc to cancel'].join('\n');
// The folder trust question of Claude Code.
const TRUST_SCREEN = ['Do you trust the files in this folder?', '❯ No, exit', '  Yes, proceed'].join('\n');
// A working provider.
const WORKING_SCREEN = ['⏺ Reading files', '✻ Thinking… (esc to interrupt)'].join('\n');

const HOST = { machine_id: 'machine-a', hostname: 'host-a', boot_id: 'boot-a', boot_time: 1_000 };
const LEADER: TeamLeaderProcess = { pid: 4321, start_identity: 'linux:boot-a:777', boot_id: 'boot-a', pid_namespace: null, machine_id: 'machine-a' };
const PARKED: WorkerParked = {
  pane_id: '%w1',
  reason: 'sleep',
  interrupted: false,
  parked_at: '2026-12-31T00:00:00.000Z',
  conversation: null,
};

function configOf(name: string, workers: WorkerInfo[], overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name,
    task: 'task',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: workers.length,
    max_workers: 20,
    workers,
    ...overrides,
  } as TeamConfig;
}

function workerOf(name: string, overrides: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    name,
    index: 1,
    role: 'executor',
    assigned_tasks: [],
    pane_id: `%${name}`,
    launch_attempt_id: `attempt-${name}`,
    worker_cli: 'claude',
    ...overrides,
  };
}

function teamOf(instanceId: string, teamName: string, workers: WorkerInfo[]): LocalTeam {
  return {
    instance_id: instanceId,
    team_name: teamName,
    cwd: 'project',
    team_state_root: 'project/state',
    created_at: '2026-12-31T00:00:00.000Z',
    config: configOf(teamName, workers),
  };
}

function leaderReaders(overrides: Partial<TeamLeaderReaders> = {}): TeamLeaderReaders {
  return {
    hostBoot: () => HOST,
    bootId: () => 'boot-a',
    pidNamespace: () => null,
    processEnded: () => false,
    startIdentity: () => 'linux:boot-a:777',
    ...overrides,
  };
}

interface Fake {
  screen?: string;
  /** CPU seconds the worker's provider tree uses per second of wall time. */
  cpuRate?: number;
  /** CPU seconds the worker's reaped children use per second of wall time. */
  childRate?: number;
  inProgress?: boolean;
  status?: WorkerStatus['state'];
  launch?: WorkerLaunch;
}

/**
 * Fake reads of a team's workers, keyed by worker name. A fake clock moves only by the waits, and the process table grows with
 * the clock, so the CPU time of each tree depends on how long the window was.
 */
function world(
  fakes: Record<string, Fake>,
  options: { table?: boolean; children?: (clock: number) => ProcessRow[]; childTime?: boolean } = {},
): { deps: AssessDeps; waits: number[] } {
  let clock = 0;
  const waits: number[] = [];
  const names = Object.keys(fakes);
  const rootOf = (name: string): number => 1000 + names.indexOf(name);
  const table = (): Map<number, ProcessRow> => {
    const rows = new Map<number, ProcessRow>();
    for (const name of names) {
      const pid = rootOf(name);
      const rate = fakes[name]?.cpuRate ?? 0;
      const childRate = fakes[name]?.childRate ?? 0;
      const childCpuSeconds = options.childTime === false ? null : childRate * (clock / 1000);
      rows.set(pid, {
        pid,
        ppid: 1,
        rssKb: 1,
        cpuSeconds: 10 + rate * (clock / 1000),
        childCpuSeconds,
        ageSeconds: 100,
        command: 'provider',
      });
    }
    for (const row of options.children?.(clock) ?? []) rows.set(row.pid, row);
    return rows;
  };
  const deps: AssessDeps = {
    now: () => clock,
    wait: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
    readTable: async () => (options.table === false ? null : table()),
    listTasks: async () => names
      .filter((name) => fakes[name]?.inProgress === true)
      .map((name): TeamTask => ({
        id: name,
        subject: 'task',
        description: 'task',
        status: 'in_progress',
        owner: name,
        created_at: '2026-12-31T00:00:00.000Z',
      })),
    readStatus: async (_teamName, workerName) => fakes[workerName]?.status ?? 'idle',
    readScreen: async (_config, worker) => fakes[worker.name]?.screen ?? '',
    readLaunch: async (_config, _cwd, worker) => fakes[worker.name]?.launch ?? { state: 'alive', root: rootOf(worker.name) },
  };
  return { deps, waits };
}

describe('assessLeader', () => {
  it('a live leader is alive, and the session list is not read', async () => {
    const runner = vi.fn(() => ({ agents: [] }));
    const result = await assessLeader(configOf('alpha', [], { leader_process: LEADER, leader_session_id: 'sess-1' }), {
      leaderReaders: leaderReaders(),
      runner,
    });
    expect(result).toEqual({ state: 'alive', reason: 'same_process' });
    expect(runner).not.toHaveBeenCalled();
  });

  it('a team without a leader record is unknown with no_record', async () => {
    const result = await assessLeader(configOf('alpha', []), { leaderReaders: leaderReaders() });
    expect(result).toEqual({ state: 'unknown', reason: 'no_record' });
  });

  it('a leader whose pid now belongs to another process is dead, and is not listed as resumable', async () => {
    const runner = vi.fn(() => ({ agents: [] }));
    const result = await assessLeader(configOf('alpha', [], { leader_process: LEADER, leader_session_id: 'sess-1' }), {
      leaderReaders: leaderReaders({ startIdentity: () => 'linux:boot-a:999', processEnded: () => true }),
      runner,
    });
    expect(result).toEqual({ state: 'dead', reason: 'process_ended' });
    expect(runner).toHaveBeenCalledOnce();
  });

  it('a dead leader listed as a background session is resumable', async () => {
    const result = await assessLeader(configOf('alpha', [], { leader_process: LEADER, leader_session_id: 'sess-1' }), {
      leaderReaders: leaderReaders({ startIdentity: () => 'linux:boot-a:999', processEnded: () => true }),
      runner: () => ({ agents: [{ kind: 'background', sessionId: 'sess-1' }] }),
    });
    expect(result).toEqual({ state: 'resumable', reason: 'background_session' });
  });

  it('a dead leader whose session is listed with a pid is alive', async () => {
    const result = await assessLeader(configOf('alpha', [], { leader_process: LEADER, leader_session_id: 'sess-1' }), {
      leaderReaders: leaderReaders({ startIdentity: () => 'linux:boot-a:999', processEnded: () => true }),
      runner: () => ({ agents: [{ kind: 'interactive', sessionId: 'sess-1', pid: 88 }] }),
    });
    expect(result).toEqual({ state: 'alive', reason: 'running_session' });
  });

  it('a leader that resumed between two readings is alive on the second one', async () => {
    const listings: unknown[][] = [[], [{ kind: 'interactive', sessionId: 'sess-1', pid: 88 }]];
    let reads = 0;
    const deps: AssessDeps = {
      leaderReaders: leaderReaders({ startIdentity: () => 'linux:boot-a:999', processEnded: () => true }),
      runner: () => {
        reads += 1;
        return { agents: listings[reads - 1] ?? [] };
      },
    };
    const config = configOf('alpha', [], { leader_process: LEADER, leader_session_id: 'sess-1' });
    await expect(assessLeader(config, deps)).resolves.toEqual({ state: 'dead', reason: 'process_ended' });
    await expect(assessLeader(config, deps)).resolves.toEqual({ state: 'alive', reason: 'running_session' });
  });

  it('an unreadable session list is unknown with sessions_unreadable', async () => {
    const result = await assessLeader(configOf('alpha', [], { leader_process: LEADER, leader_session_id: 'sess-1' }), {
      leaderReaders: leaderReaders({ startIdentity: () => 'linux:boot-a:999', processEnded: () => true }),
      runner: () => ({ error: 'exit 1' }),
    });
    expect(result).toEqual({ state: 'unknown', reason: 'sessions_unreadable' });
  });

  it('a leader from an earlier boot is ended, and the session list is not read', async () => {
    const runner = vi.fn(() => ({ agents: [] }));
    const config = configOf('alpha', [], {
      host_boot: { machine_id: 'machine-a', hostname: 'host-a', boot_id: 'boot-old', boot_time: 500 },
      leader_process: { ...LEADER, boot_id: 'boot-old' },
    });
    const result = await assessLeader(config, { leaderReaders: leaderReaders(), runner });
    expect(result).toEqual({ state: 'ended', reason: 'previous_boot' });
    expect(runner).not.toHaveBeenCalled();
  });
});

describe('listClaudeSessions', () => {
  it('splits one read into running sessions, which have a pid, and resumable background ones, which have none', async () => {
    const rows = [
      { kind: 'background', sessionId: 'bg-1' },
      { kind: 'background', sessionId: 'bg-2', pid: 77 },
      { kind: 'interactive', sessionId: 'fg-1', pid: 78 },
      { kind: 'interactive', sessionId: 'fg-2' },
    ];
    const runner = vi.fn(() => ({ agents: rows }));
    await expect(listClaudeSessions(runner)).resolves.toEqual({
      running: new Set(['bg-2', 'fg-1']),
      resumable: new Set(['bg-1']),
    });
    expect(runner).toHaveBeenCalledWith(['claude', 'agents', '--json', '--all']);
    await expect(listClaudeSessions(() => ({ error: 'exit 1' }))).resolves.toBeNull();
  });
});

describe('assessTeams', () => {
  it('six helpers share one 60 s wait, and a team with idle helpers is idle', async () => {
    const names = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'];
    const fakes: Record<string, Fake> = {};
    for (const name of names) fakes[name] = { screen: IDLE_SCREEN };
    const { deps, waits } = world(fakes);
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', names.map((name) => workerOf(name)))], deps);
    expect(waits).toEqual([60_000]);
    expect(result.get('instance-alpha')).toBe('idle');
  });

  it('an idle screen whose tree uses 5 s of CPU in the window is busy', async () => {
    const { deps, waits } = world({ w1: { screen: IDLE_SCREEN, cpuRate: 5 / 60 } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], deps);
    expect(waits).toEqual([60_000]);
    expect(result.get('instance-alpha')).toBe('busy');
  });

  it('a choice dialog with the Esc footer and no task in progress is busy', async () => {
    const { deps } = world({ w1: { screen: CHOICE_SCREEN } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], deps);
    expect(result.get('instance-alpha')).toBe('busy');
  });

  it('a folder trust question is busy', async () => {
    const { deps } = world({ w1: { screen: TRUST_SCREEN } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], deps);
    expect(result.get('instance-alpha')).toBe('busy');
  });

  it('a helper with a task in progress is busy', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN, inProgress: true } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], deps);
    expect(result.get('instance-alpha')).toBe('busy');
  });

  it('an unreadable process table is unknown', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN } }, { table: false });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], deps);
    expect(result.get('instance-alpha')).toBe('unknown');
  });

  it('an unreadable screen is unknown', async () => {
    const { deps } = world({ w1: { screen: '' } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], deps);
    expect(result.get('instance-alpha')).toBe('unknown');
  });

  it('a parked helper that still has its pane and a working screen is busy, not stopped', async () => {
    const { deps } = world({ w1: { screen: WORKING_SCREEN } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1', { parked: PARKED })])], deps);
    expect(result.get('instance-alpha')).toBe('busy');
  });

  it('a parked helper without its pane is stopped, and a team of stopped helpers is ended', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN } });
    const result = await assessTeams([
      teamOf('instance-alpha', 'alpha', [workerOf('w1', { parked: PARKED, pane_id: undefined })]),
    ], deps);
    expect(result.get('instance-alpha')).toBe('ended');
  });

  it('a helper whose status is working is busy', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN, status: 'working' } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], deps);
    expect(result.get('instance-alpha')).toBe('busy');
  });

  it('a provider that is dead for every helper ends the team', async () => {
    const dead = { state: 'dead' as const, root: null };
    const { deps } = world({ w1: { launch: dead }, w2: { launch: dead } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1'), workerOf('w2')])], deps);
    expect(result.get('instance-alpha')).toBe('ended');
  });

  it('a provider in an unknown state is unknown', async () => {
    const { deps } = world({ w1: { launch: { state: 'unknown', root: null } } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], deps);
    expect(result.get('instance-alpha')).toBe('unknown');
  });

  it('unreadable tasks are unknown', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], {
      ...deps,
      listTasks: async () => null,
    });
    expect(result.get('instance-alpha')).toBe('unknown');
  });

  it('a parked helper without its pane whose cleanup is pending is unknown', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN } });
    const result = await assessTeams([
      teamOf('instance-alpha', 'alpha', [workerOf('w1', { parked: { ...PARKED, cleanup_pending: true }, pane_id: undefined })]),
    ], deps);
    expect(result.get('instance-alpha')).toBe('unknown');
  });

  it('an idle helper beside a busy one is busy', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN }, w2: { screen: IDLE_SCREEN, status: 'working' } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1'), workerOf('w2')])], deps);
    expect(result.get('instance-alpha')).toBe('busy');
  });

  it('an idle helper beside an unknown one is unknown', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN }, w2: { screen: '' } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1'), workerOf('w2')])], deps);
    expect(result.get('instance-alpha')).toBe('unknown');
  });

  it('an idle helper beside a stopped one is idle', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN }, w2: { launch: { state: 'dead', root: null } } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1'), workerOf('w2')])], deps);
    expect(result.get('instance-alpha')).toBe('idle');
  });

  it('a provider process that changes between the samples is unknown', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN } });
    const roots = [1000, 1001];
    let reads = 0;
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], {
      ...deps,
      readLaunch: async () => {
        reads += 1;
        return { state: 'alive', root: roots[reads - 1] ?? null };
      },
    });
    expect(result.get('instance-alpha')).toBe('unknown');
  });

  it('a provider whose tree is in neither process table read is unknown, never idle', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], {
      ...deps,
      readLaunch: async () => ({ state: 'alive', root: 9999 }),
    });
    expect(result.get('instance-alpha')).toBe('unknown');
  });

  it('a helper process started inside the window counts its whole CPU time, so a busy one makes the team busy', async () => {
    const child: ProcessRow = { pid: 2000, ppid: 1000, rssKb: 1, cpuSeconds: 2, childCpuSeconds: 0, ageSeconds: 5, command: 'build' };
    const { deps } = world({ w1: { screen: IDLE_SCREEN } }, { children: (clock) => (clock > 0 ? [child] : []) });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], deps);
    expect(result.get('instance-alpha')).toBe('busy');
  });

  it('a helper process from the first read that is gone by the second makes the team unknown, never idle', async () => {
    const child: ProcessRow = { pid: 2000, ppid: 1000, rssKb: 1, cpuSeconds: 0.5, childCpuSeconds: 0, ageSeconds: 100, command: 'build' };
    const { deps } = world({ w1: { screen: IDLE_SCREEN } }, { children: (clock) => (clock === 0 ? [child] : []) });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], deps);
    expect(result.get('instance-alpha')).toBe('unknown');
  });

  it('a helper process that started and ended inside the window counts through the CPU time its parent reaped', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN, childRate: 0.05 } });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], deps);
    expect(result.get('instance-alpha')).toBe('busy');
  });

  it('a host that reports no child CPU time counts reaped children as 0, as before', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN, childRate: 0.05 } }, { childTime: false });
    const result = await assessTeams([teamOf('instance-alpha', 'alpha', [workerOf('w1')])], deps);
    expect(result.get('instance-alpha')).toBe('idle');
  });
});

describe('confirmTeamIdle', () => {
  it('is true only when every helper is idle or stopped, and reads no window', async () => {
    const idle = world({ w1: { screen: IDLE_SCREEN }, w2: { screen: IDLE_SCREEN } });
    await expect(confirmTeamIdle(configOf('alpha', [workerOf('w1'), workerOf('w2')]), 'project', idle.deps))
      .resolves.toBe(true);
    expect(idle.waits).toEqual([]);

    const choice = world({ w1: { screen: IDLE_SCREEN }, w2: { screen: CHOICE_SCREEN } });
    await expect(confirmTeamIdle(configOf('alpha', [workerOf('w1'), workerOf('w2')]), 'project', choice.deps))
      .resolves.toBe(false);
  });

  it('is false when reading the tasks throws', async () => {
    const { deps } = world({ w1: { screen: IDLE_SCREEN } });
    await expect(confirmTeamIdle(configOf('alpha', [workerOf('w1')]), 'project', {
      ...deps,
      listTasks: () => Promise.reject(new Error('tasks unreadable')),
    })).resolves.toBe(false);
  });
});

function ownedOf(overrides: Partial<OwnedProcess> = {}): OwnedProcess {
  return {
    id: 'record-1',
    pid: 500,
    parentPid: 400,
    kind: 'lsp',
    group: false,
    createdAt: '2026-12-31T00:00:00.000Z',
    strictStart: 'linux:boot-a:900',
    parentStrictStart: 'linux:boot-a:800',
    deadlineAt: null,
    state: 'orphan',
    ...overrides,
  };
}

/** The identity of the record's process still matches; its registering process is proven dead. */
function ownedDeps(overrides: AssessDeps = {}): AssessDeps {
  return { observeIdentity: (pid) => (pid === 500 ? 'matching' : 'dead'), ...overrides };
}

function languageServerCpu(rate: number): AssessDeps {
  let clock = 0;
  return ownedDeps({
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
    readTable: async () => new Map<number, ProcessRow>([
      [500, { pid: 500, ppid: 400, rssKb: 1, cpuSeconds: 10 + (rate * clock) / 1000, childCpuSeconds: 0, ageSeconds: 100, command: 'lsp' }],
    ]),
  });
}

describe('assessOwned', () => {
  it('a kind outside the table is never stopped', async () => {
    await expect(assessOwned(ownedOf({ kind: 'shared-serve' }), ownedDeps())).resolves.toBe('never');
  });

  it('a language server orphan is stoppable with under 1 s of CPU in 60 s, and busy above it', async () => {
    await expect(assessOwned(ownedOf(), languageServerCpu(0.01))).resolves.toBe('stoppable');
    await expect(assessOwned(ownedOf(), languageServerCpu(5 / 60))).resolves.toBe('busy');
  });

  it('a council seat is busy before its deadline and stoppable after it', async () => {
    const deadlineAt = '2026-12-31T00:10:00.000Z';
    const record = ownedOf({ kind: 'council', deadlineAt });
    await expect(assessOwned(record, ownedDeps({ now: () => Date.parse('2026-12-31T00:05:00.000Z') }))).resolves.toBe('busy');
    await expect(assessOwned(record, ownedDeps({ now: () => Date.parse('2026-12-31T00:15:00.000Z') }))).resolves.toBe('stoppable');
  });

  it('a process whose registering process is alive is busy', async () => {
    await expect(assessOwned(ownedOf({ state: 'running' }), ownedDeps())).resolves.toBe('busy');
  });

  it.each<[OwnedProcess['kind'], string, string]>([
    ['ask', '2026-12-31T00:05:00.000Z', 'busy'],
    ['ask', '2026-12-31T00:15:00.000Z', 'stoppable'],
    ['infer', '2026-12-31T00:05:00.000Z', 'busy'],
    ['infer', '2026-12-31T00:15:00.000Z', 'stoppable'],
  ])('a %s process at %s is %s', async (kind, now, expected) => {
    const record = ownedOf({ kind, deadlineAt: '2026-12-31T00:10:00.000Z' });
    await expect(assessOwned(record, ownedDeps({ now: () => Date.parse(now) }))).resolves.toBe(expected);
  });

  it.each<[OwnedProcess['kind'], string | null]>([
    ['ask', null],
    ['ask', 'not-a-date'],
    ['infer', null],
    ['infer', 'not-a-date'],
  ])('a %s process with deadline %s is unknown', async (kind, deadlineAt) => {
    await expect(assessOwned(ownedOf({ kind, deadlineAt }), ownedDeps())).resolves.toBe('unknown');
  });

  it('an orphan whose registering process matches, without a parent start identity, is unknown', async () => {
    await expect(assessOwned(ownedOf({ parentStrictStart: null }), ownedDeps({ observeIdentity: () => 'matching' })))
      .resolves.toBe('unknown');
  });

  it('a record without a strict identity, or whose identity no longer matches, is unknown', async () => {
    await expect(assessOwned(ownedOf({ strictStart: null }), languageServerCpu(0))).resolves.toBe('unknown');
    await expect(assessOwned(ownedOf(), ownedDeps({ observeIdentity: () => 'dead' }))).resolves.toBe('unknown');
  });
});
