import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OwnedProcess } from '../../../../scripts/lib/owned-processes.mjs';
import type { StopResult } from '../../../cli/commands/doctor-processes.js';
import { acquireFileLock, releaseFileLock } from '../../../lib/file-lock.js';
import type { LocalTeam } from '../../../team/local-teams.js';
import type { SleepTeamOptions, SleepTeamResult } from '../../../team/team-sleep.js';
import type { TeamConfig, TeamLeaderProcess, WorkerInfo } from '../../../team/types.js';
import type { LeaderAssessment, OwnedAssessment, TeamAssessment } from '../assess.js';
import { readAbandonedState, type AbandonedItem } from '../state.js';
import { runAbandonedCycle, runAbandonedSweep, sweepSettings, type SweepDeps, type SweepSettings } from '../sweep.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-31T00:00:00.000Z');
const STOP: SweepSettings = { mode: 'stop', graceMs: 30 * MINUTE };
const INSTANCE = '11111111-1111-4111-8111-111111111111';
const KEY = `team:${INSTANCE}:4321:linux:boot-a:777`;
const LEADER: TeamLeaderProcess = { pid: 4321, start_identity: 'linux:boot-a:777', boot_id: 'boot-a', pid_namespace: null, machine_id: 'machine-a' };
const DEAD: LeaderAssessment = { state: 'dead', reason: 'process_ended' };
const ASLEEP: SleepTeamResult = { outcome: 'asleep', workers: [] };
const PARTIAL: SleepTeamResult = { outcome: 'partial', workers: [] };
const SIGNALLED: StopResult = { pid: '500', outcome: 'signalled', reason: 'SIGTERM sent; the process has ended', ended: true };
const UNENDED: StopResult = { pid: '500', outcome: 'signalled', reason: 'SIGTERM sent; the process has not ended yet', ended: false };

function refusal(reason: string): SleepTeamResult {
  return { outcome: 'refused', reason, workers: [] };
}

function at(ms: number): string {
  return new Date(ms).toISOString();
}

function teamOf(cwd: string, overrides: Partial<TeamConfig> = {}): LocalTeam {
  const workers: WorkerInfo[] = [];
  return {
    instance_id: INSTANCE,
    team_name: 'api',
    cwd,
    team_state_root: join(cwd, 'state'),
    created_at: at(START),
    config: {
      name: 'api',
      instance_id: INSTANCE,
      leader_session_id: 'session-1',
      leader_process: LEADER,
      workers,
      ...overrides,
    } as TeamConfig,
  };
}

function ownedOf(overrides: Partial<OwnedProcess> = {}): OwnedProcess {
  return {
    id: 'record-1',
    pid: 500,
    parentPid: 400,
    kind: 'ask',
    group: false,
    createdAt: at(START),
    strictStart: 'linux:boot-a:900',
    parentStrictStart: 'linux:boot-a:800',
    deadlineAt: null,
    state: 'orphan',
    ...overrides,
  };
}

/** What the reads report now. The clock and these values are changed by each test between cycles. */
interface World {
  now: number;
  teams: LocalTeam[];
  processes: OwnedProcess[];
  leader: LeaderAssessment;
  verdict: TeamAssessment;
  processVerdict: OwnedAssessment;
  sleepResults: SleepTeamResult[];
}

function worldOf(cwd: string): World {
  return {
    now: START,
    teams: [teamOf(cwd)],
    processes: [],
    leader: DEAD,
    verdict: 'idle',
    processVerdict: 'stoppable',
    sleepResults: [],
  };
}

function depsOf(w: World, root: string, extra: SweepDeps = {}) {
  const sleep = vi.fn(async (_teamName: string, _cwd: string, _options: SleepTeamOptions): Promise<SleepTeamResult> => {
    return w.sleepResults.shift() ?? ASLEEP;
  });
  const stop = vi.fn(async (_pid: string, _options: { strict: boolean }): Promise<StopResult> => SIGNALLED);
  const deps: SweepDeps = {
    now: () => w.now,
    modeFile: join(root, 'abandoned', 'cleanup-mode'),
    stateFile: join(root, 'abandoned', 'state.json'),
    lockFile: join(root, 'abandoned', 'sweep.lock'),
    listTeams: async () => w.teams,
    listProcesses: () => w.processes,
    assessLeader: async () => w.leader,
    assessTeams: async (teams) => new Map(teams.map((team) => [team.instance_id ?? '', w.verdict])),
    assessProcess: async () => w.processVerdict,
    confirmIdle: async () => true,
    sleep,
    stopProcess: stop,
    moduleExists: () => true,
    wait: async (ms) => {
      w.now += ms;
    },
    ...extra,
  };
  return { deps, sleep, stop };
}

describe('sweepSettings', () => {
  it.each([
    [undefined],
    ['0'],
    ['yes'],
    [''],
  ])('is off when OMC_ABANDONED_CLEANUP is %s', (value) => {
    expect(sweepSettings(value === undefined ? {} : { OMC_ABANDONED_CLEANUP: value }, 'linux')).toBeNull();
  });

  it('a mode file wins over the environment, and off in it turns the sweep off', () => {
    expect(sweepSettings({ OMC_ABANDONED_CLEANUP: 'stop' }, 'linux', 'off')).toBeNull();
    expect(sweepSettings({}, 'linux', 'stop')).toEqual({ mode: 'stop', graceMs: 30 * MINUTE });
    expect(sweepSettings({ OMC_ABANDONED_CLEANUP: 'stop' }, 'linux', 'report')).toEqual({ mode: 'report', graceMs: 30 * MINUTE });
    expect(sweepSettings({ OMC_ABANDONED_CLEANUP: 'stop' }, 'win32', 'stop')).toEqual({ mode: 'report', graceMs: 30 * MINUTE });
  });

  it('reports only in report mode and stops idle leftovers in stop mode', () => {
    expect(sweepSettings({ OMC_ABANDONED_CLEANUP: 'report' }, 'linux')).toEqual({ mode: 'report', graceMs: 30 * MINUTE });
    expect(sweepSettings({ OMC_ABANDONED_CLEANUP: 'stop' }, 'darwin')).toEqual({ mode: 'stop', graceMs: 30 * MINUTE });
  });

  it('is report only on Windows whatever the setting', () => {
    expect(sweepSettings({ OMC_ABANDONED_CLEANUP: 'stop' }, 'win32')).toEqual({ mode: 'report', graceMs: 30 * MINUTE });
  });

  it.each([
    [undefined, 30],
    ['', 30],
    ['4', 30],
    ['5', 5],
    ['1440', 1440],
    ['1441', 30],
    ['abc', 30],
    ['2.5', 30],
  ])('reads OMC_ABANDONED_GRACE_MINUTES %s as %s minutes', (value, minutes) => {
    const env = value === undefined
      ? { OMC_ABANDONED_CLEANUP: 'stop' }
      : { OMC_ABANDONED_CLEANUP: 'stop', OMC_ABANDONED_GRACE_MINUTES: value };
    expect(sweepSettings(env, 'linux')?.graceMs).toBe(minutes * MINUTE);
  });
});

describe('runAbandonedCycle', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-abandoned-sweep-')));
    mkdirSync(join(root, 'abandoned'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('leaves an idle team of a dead leader alone for 29 minutes, then puts it to sleep at 30', async () => {
    const w = worldOf(root);
    const { deps, sleep } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);

    w.now = START + 29 * MINUTE;
    await runAbandonedCycle(STOP, deps);
    expect(sleep).not.toHaveBeenCalled();

    w.now = START + 30 * MINUTE;
    const items = await runAbandonedCycle(STOP, deps);
    expect(sleep).toHaveBeenCalledOnce();
    expect(sleep).toHaveBeenCalledWith('api', root, expect.objectContaining({
      instanceId: INSTANCE,
      reason: 'leader_gone',
      expectedLeader: { session_id: 'session-1', process: LEADER },
      confirmIdle: expect.any(Function),
    }));
    expect(items).toEqual([expect.objectContaining({ key: KEY, state: 'stopped', evidence: 'asleep' })]);
  });

  it('drops the waiting entry and puts nothing to sleep when the leader is alive again before the 30th minute', async () => {
    const w = worldOf(root);
    const { deps, sleep } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);

    w.now = START + 29 * MINUTE;
    await runAbandonedCycle(STOP, deps);

    w.leader = { state: 'alive', reason: 'same_process' };
    w.now = START + 29 * MINUTE + 30_000;
    expect(await runAbandonedCycle(STOP, deps)).toEqual([]);
    expect(readAbandonedState(join(root, 'abandoned', 'state.json')).items).toEqual([]);

    w.now = START + 30 * MINUTE;
    await runAbandonedCycle(STOP, deps);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('a team busy at its 30th minute is judged again at 40 and put to sleep once', async () => {
    const w = worldOf(root);
    w.verdict = 'busy';
    const { deps, sleep } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);

    w.now = START + 30 * MINUTE;
    const busy = await runAbandonedCycle(STOP, deps);
    expect(sleep).not.toHaveBeenCalled();
    expect(busy).toEqual([expect.objectContaining({ state: 'busy', first_seen_at: at(START) })]);

    w.verdict = 'idle';
    w.now = START + 40 * MINUTE;
    await runAbandonedCycle(STOP, deps);
    expect(sleep).toHaveBeenCalledOnce();
  });

  it('never puts a team to sleep while its leader is unknown, even after 24 hours', async () => {
    const w = worldOf(root);
    w.leader = { state: 'unknown', reason: 'unreadable' };
    const { deps, sleep, stop } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);

    w.now = START + 30 * MINUTE;
    const unknown = await runAbandonedCycle(STOP, deps);
    expect(unknown).toEqual([expect.objectContaining({ state: 'unknown', cause: 'leader_unknown' })]);

    w.now = START + 24 * HOUR;
    await runAbandonedCycle(STOP, deps);
    expect(sleep).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it('a leader whose session list cannot be read first waits, then counts from the first dead reading', async () => {
    const w = worldOf(root);
    w.leader = { state: 'unknown', reason: 'sessions_unreadable' };
    const { deps, sleep } = depsOf(w, root);
    const first = await runAbandonedCycle(STOP, deps);
    expect(first).toEqual([expect.objectContaining({ state: 'waiting', cause: 'leader_unknown' })]);

    w.leader = DEAD;
    w.now = START + 5 * MINUTE;
    await runAbandonedCycle(STOP, deps);

    w.now = START + 34 * MINUTE;
    await runAbandonedCycle(STOP, deps);
    expect(sleep).not.toHaveBeenCalled();

    w.now = START + 35 * MINUTE;
    await runAbandonedCycle(STOP, deps);
    expect(sleep).toHaveBeenCalledOnce();
  });

  it('keeps a dead leader entry as it was when the session list cannot be read again', async () => {
    const w = worldOf(root);
    const { deps } = depsOf(w, root);
    const [waiting] = await runAbandonedCycle(STOP, deps);

    w.leader = { state: 'unknown', reason: 'sessions_unreadable' };
    w.now = START + 10 * MINUTE;
    const [kept] = await runAbandonedCycle(STOP, deps);
    expect(kept).toEqual(waiting);
  });

  it.each([
    ['alive', { state: 'alive', reason: 'same_process' }],
    ['resumable', { state: 'resumable', reason: 'background_session' }],
    ['ended', { state: 'ended', reason: 'previous_boot' }],
    ['without a leader record', { state: 'unknown', reason: 'no_record' }],
    ['on another host', { state: 'unknown', reason: 'foreign_host' }],
  ] as const)('leaves no entry and puts nothing to sleep when the leader is %s', async (_label, leader) => {
    const w = worldOf(root);
    w.leader = leader;
    const { deps, sleep } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);
    w.now = START + 30 * MINUTE;
    const items = await runAbandonedCycle(STOP, deps);
    expect(items).toEqual([]);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('a refusal not_idle makes the entry busy, and the sleep is tried again 5 minutes later', async () => {
    const w = worldOf(root);
    w.sleepResults = [refusal('not_idle')];
    const { deps, sleep } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);

    w.now = START + 30 * MINUTE;
    const busy = await runAbandonedCycle(STOP, deps);
    expect(busy).toEqual([expect.objectContaining({ state: 'busy', evidence: 'not_idle' })]);

    w.now = START + 35 * MINUTE;
    const stopped = await runAbandonedCycle(STOP, deps);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(stopped).toEqual([expect.objectContaining({ state: 'stopped' })]);
  });

  it.each(['leader_changed', 'earlier_boot'])('drops the entry when sleeping is refused with %s', async (reason) => {
    const w = worldOf(root);
    w.sleepResults = [refusal(reason)];
    const { deps, sleep } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);

    w.now = START + 30 * MINUTE;
    expect(await runAbandonedCycle(STOP, deps)).toEqual([]);
    expect(sleep).toHaveBeenCalledOnce();
  });

  it('retries a partial sleep at most three times, then refuses it', async () => {
    const w = worldOf(root);
    w.sleepResults = [PARTIAL, PARTIAL, PARTIAL, PARTIAL];
    const { deps, sleep } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);

    let items: AbandonedItem[] = [];
    for (const minutes of [30, 35, 40, 45, 50]) {
      w.now = START + minutes * MINUTE;
      items = await runAbandonedCycle(STOP, deps);
    }
    expect(sleep).toHaveBeenCalledTimes(4);
    expect(items).toEqual([expect.objectContaining({ state: 'refused', evidence: 'partial' })]);
  });

  it('report mode never puts a team to sleep and keeps its entry', async () => {
    const w = worldOf(root);
    const { deps, sleep } = depsOf(w, root);
    await runAbandonedCycle({ mode: 'report', graceMs: 30 * MINUTE }, deps);

    w.now = START + 30 * MINUTE;
    const items = await runAbandonedCycle({ mode: 'report', graceMs: 30 * MINUTE }, deps);
    expect(sleep).not.toHaveBeenCalled();
    expect(items).toEqual([expect.objectContaining({ state: 'waiting', key: KEY })]);
  });

  it('a state file that cannot be read forgets its entries, so nothing is stopped at once', async () => {
    const w = worldOf(root);
    const { deps, sleep } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);

    writeFileSync(join(root, 'abandoned', 'state.json'), 'not json');
    w.now = START + 30 * MINUTE;
    const items = await runAbandonedCycle(STOP, deps);
    expect(sleep).not.toHaveBeenCalled();
    expect(items).toEqual([expect.objectContaining({ state: 'waiting', first_seen_at: at(START + 30 * MINUTE) })]);
  });

  it('a team still asleep keeps its stopped entry and is not put to sleep again', async () => {
    const w = worldOf(root);
    w.teams = [teamOf(root, { sleep: { phase: 'asleep' } as TeamConfig['sleep'] })];
    const { deps, sleep } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);
    w.now = START + 30 * MINUTE;
    w.sleepResults = [];
    const first = await runAbandonedCycle(STOP, deps);
    w.now = START + 40 * MINUTE;
    const second = await runAbandonedCycle(STOP, deps);
    expect(sleep).toHaveBeenCalledOnce();
    expect(second).toEqual(first);
    expect(second).toEqual([expect.objectContaining({ state: 'stopped' })]);
  });

  it('a stopped team that is no longer asleep was woken, so its entry goes', async () => {
    const w = worldOf(root);
    const { deps } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);
    w.now = START + 30 * MINUTE;
    expect(await runAbandonedCycle(STOP, deps)).toEqual([expect.objectContaining({ state: 'stopped' })]);

    w.teams = [teamOf(root)];
    delete w.teams[0].config.sleep;
    w.now = START + 31 * MINUTE;
    expect(await runAbandonedCycle(STOP, deps)).toEqual([]);
  });

  it('a team without an instance id is never a candidate', async () => {
    const w = worldOf(root);
    w.teams = [{ ...teamOf(root), instance_id: null }];
    const { deps, sleep } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);
    w.now = START + 30 * MINUTE;
    expect(await runAbandonedCycle(STOP, deps)).toEqual([]);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('stops an orphan process after the grace period, with a strict stop', async () => {
    const w = worldOf(root);
    w.teams = [];
    w.processes = [ownedOf()];
    const { deps, stop } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);
    expect(stop).not.toHaveBeenCalled();

    w.now = START + 30 * MINUTE;
    const items = await runAbandonedCycle(STOP, deps);
    expect(stop).toHaveBeenCalledWith('500', { strict: true });
    expect(items).toEqual([
      expect.objectContaining({ key: 'process:record-1', name: 'ask process (pid 500)', state: 'stopped' }),
    ]);
  });

  it('a signal that did not end the process is a refusal with its reason', async () => {
    const w = worldOf(root);
    w.teams = [];
    w.processes = [ownedOf()];
    const { deps } = depsOf(w, root, { stopProcess: async () => UNENDED });
    await runAbandonedCycle(STOP, deps);

    w.now = START + 30 * MINUTE;
    expect(await runAbandonedCycle(STOP, deps)).toEqual([
      expect.objectContaining({ key: 'process:record-1', state: 'refused', evidence: UNENDED.reason }),
    ]);
  });

  it.each([
    ['stopped', SIGNALLED, 'stopped'],
    ['refused', UNENDED, 'refused'],
  ] as const)('a %s process keeps its entry after its record leaves the list', async (_label, result, state) => {
    const w = worldOf(root);
    w.teams = [];
    w.processes = [ownedOf()];
    const { deps } = depsOf(w, root, { stopProcess: async () => result });
    await runAbandonedCycle(STOP, deps);

    w.now = START + 30 * MINUTE;
    const first = await runAbandonedCycle(STOP, deps);
    expect(first).toEqual([expect.objectContaining({ key: 'process:record-1', state })]);

    w.processes = [];
    w.now = START + 35 * MINUTE;
    expect(await runAbandonedCycle(STOP, deps)).toEqual(first);
  });

  it.each([
    ['stop', STOP],
    ['report', { mode: 'report', graceMs: 30 * MINUTE }],
  ] as const)('a team whose workers have ended leaves no entry and is not put to sleep in %s mode', async (_label, settings) => {
    const w = worldOf(root);
    w.verdict = 'ended';
    const { deps, sleep } = depsOf(w, root);
    await runAbandonedCycle(settings, deps);

    w.now = START + 30 * MINUTE;
    expect(await runAbandonedCycle(settings, deps)).toEqual([]);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each(['unreadable', 'sessions_unreadable'] as const)('a dead leader entry keeps its first_seen_at when the leader is then %s', async (reason) => {
    const w = worldOf(root);
    const { deps } = depsOf(w, root);
    const [waiting] = await runAbandonedCycle(STOP, deps);

    w.leader = { state: 'unknown', reason };
    w.now = START + 10 * MINUTE;
    const [kept] = await runAbandonedCycle(STOP, deps);
    expect(kept).toEqual(waiting);
    expect(kept.first_seen_at).toBe(at(START));
  });

  it('a leader that cannot be read again keeps the waiting entry and tries no sleep', async () => {
    const w = worldOf(root);
    const readings: LeaderAssessment[] = [DEAD, DEAD, { state: 'unknown', reason: 'unreadable' }];
    const { deps, sleep } = depsOf(w, root, { assessLeader: async () => readings.shift() ?? DEAD });
    const [waiting] = await runAbandonedCycle(STOP, deps);

    w.now = START + 30 * MINUTE;
    const items = await runAbandonedCycle(STOP, deps);
    expect(sleep).not.toHaveBeenCalled();
    expect(items).toEqual([waiting]);
    expect(items[0]?.first_seen_at).toBe(at(START));
  });

  it('writes a sleep before a later step of the cycle fails, so the sleep is kept', async () => {
    const w = worldOf(root);
    w.processes = [ownedOf()];
    const { deps, sleep } = depsOf(w, root, {
      assessProcess: async () => {
        throw new Error('read failed');
      },
    });
    await runAbandonedCycle(STOP, deps);

    w.now = START + 30 * MINUTE;
    await expect(runAbandonedCycle(STOP, deps)).rejects.toThrow('read failed');
    expect(sleep).toHaveBeenCalledOnce();
    expect(readAbandonedState(join(root, 'abandoned', 'state.json')).items).toContainEqual(
      expect.objectContaining({ key: KEY, state: 'stopped' }),
    );
  });

  it('a team that appears while the sweep runs gets its entry at the next cycle', async () => {
    const w = worldOf(root);
    w.teams = [];
    const { deps } = depsOf(w, root);
    expect(await runAbandonedCycle(STOP, deps)).toEqual([]);

    w.teams = [teamOf(root)];
    w.now = START + 10 * MINUTE;
    expect(await runAbandonedCycle(STOP, deps)).toEqual([
      expect.objectContaining({ key: KEY, state: 'waiting', first_seen_at: at(START + 10 * MINUTE) }),
    ]);
  });

  it('an orphan process that is busy is not stopped', async () => {
    const w = worldOf(root);
    w.teams = [];
    w.processes = [ownedOf()];
    w.processVerdict = 'busy';
    const { deps, stop } = depsOf(w, root);
    await runAbandonedCycle(STOP, deps);

    w.now = START + 30 * MINUTE;
    const items = await runAbandonedCycle(STOP, deps);
    expect(stop).not.toHaveBeenCalled();
    expect(items).toEqual([expect.objectContaining({ key: 'process:record-1', state: 'busy' })]);
  });

  it('a process that the stop refuses keeps its refusal and its reason', async () => {
    const w = worldOf(root);
    w.teams = [];
    w.processes = [ownedOf()];
    const refused: StopResult = { pid: '500', outcome: 'refused', reason: 'the process is not stoppable now (busy)', ended: false };
    const { deps } = depsOf(w, root, { stopProcess: async () => refused });
    await runAbandonedCycle(STOP, deps);

    w.now = START + 30 * MINUTE;
    expect(await runAbandonedCycle(STOP, deps)).toEqual([
      expect.objectContaining({ key: 'process:record-1', state: 'refused', evidence: refused.reason }),
    ]);
  });
});

describe('runAbandonedSweep', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-abandoned-sweep-')));
    mkdirSync(join(root, 'abandoned'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const env = { OMC_ABANDONED_CLEANUP: 'stop' };

  it('does nothing while the setting is off', async () => {
    const w = worldOf(root);
    const { deps, sleep } = depsOf(w, root, { env: {}, platform: 'linux' });
    await runAbandonedSweep(deps);
    expect(sleep).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'abandoned', 'state.json'))).toBe(false);
  });

  it('ends at once when another sweep holds the lock, and touches nothing', async () => {
    const w = worldOf(root);
    const { deps, sleep } = depsOf(w, root, { env, platform: 'linux' });
    const held = await acquireFileLock(join(root, 'abandoned', 'sweep.lock'));
    expect(held).not.toBeNull();
    await runAbandonedSweep(deps);
    if (held) releaseFileLock(held);
    expect(sleep).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'abandoned', 'state.json'))).toBe(false);
  });

  it('runs nothing once the module that runs it is gone', async () => {
    const w = worldOf(root);
    const { deps, sleep } = depsOf(w, root, { env, platform: 'linux', moduleExists: () => false });
    await runAbandonedSweep(deps);
    expect(sleep).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'abandoned', 'state.json'))).toBe(false);
  });

  it('ends once nothing is pending, after the team is put to sleep, and releases the lock', async () => {
    const w = worldOf(root);
    const { deps, sleep } = depsOf(w, root, { env, platform: 'linux' });
    await runAbandonedSweep(deps);
    expect(sleep).toHaveBeenCalledOnce();
    expect(w.now).toBe(START + 30 * MINUTE);
    expect(readAbandonedState(join(root, 'abandoned', 'state.json')).items).toEqual([
      expect.objectContaining({ key: KEY, state: 'stopped' }),
    ]);
    expect(existsSync(join(root, 'abandoned', 'sweep.lock'))).toBe(false);
  });

  it('ends 24 hours after it started, while a busy team stays pending', async () => {
    const w = worldOf(root);
    w.verdict = 'busy';
    const { deps, sleep } = depsOf(w, root, { env, platform: 'linux' });
    await runAbandonedSweep(deps);
    expect(sleep).not.toHaveBeenCalled();
    expect(w.now).toBe(START + 24 * HOUR);
    expect(existsSync(join(root, 'abandoned', 'sweep.lock'))).toBe(false);
  });

  it('a leader that stays unreadable for 24 hours is never put to sleep, and the lock is released', async () => {
    const w = worldOf(root);
    w.leader = { state: 'unknown', reason: 'unreadable' };
    const { deps, sleep, stop } = depsOf(w, root, { env, platform: 'linux' });
    await runAbandonedSweep(deps);
    expect(sleep).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(w.now).toBe(START + 24 * HOUR);
    expect(existsSync(join(root, 'abandoned', 'sweep.lock'))).toBe(false);
  });

  it('a leader on another host leaves no entry, so the sweep ends in its first cycle', async () => {
    const w = worldOf(root);
    w.leader = { state: 'unknown', reason: 'foreign_host' };
    const { deps, sleep } = depsOf(w, root, { env, platform: 'linux' });
    await runAbandonedSweep(deps);
    expect(w.now).toBe(START);
    expect(sleep).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'abandoned', 'sweep.lock'))).toBe(false);
  });

  it('a report run on Windows never puts a team to sleep', async () => {
    const w = worldOf(root);
    const { deps, sleep } = depsOf(w, root, { env, platform: 'win32' });
    await runAbandonedSweep(deps);
    expect(sleep).not.toHaveBeenCalled();
    expect(readFileSync(join(root, 'abandoned', 'state.json'), 'utf8')).toContain('report mode stops nothing');
  });

  it('a mode file of off ends a sweep that a session started with the setting on, before its next cycle', async () => {
    const w = worldOf(root);
    const modeFile = join(root, 'abandoned', 'cleanup-mode');
    writeFileSync(modeFile, 'stop\n');
    const { deps, sleep } = depsOf(w, root, {
      env,
      platform: 'linux',
      wait: async (ms) => {
        w.now += ms;
        if (w.now >= START + 25 * MINUTE) writeFileSync(modeFile, 'off\n');
      },
    });
    await runAbandonedSweep(deps);
    expect(sleep).not.toHaveBeenCalled();
    expect(w.now).toBe(START + 25 * MINUTE);
  });

  it('a mode file of stop runs a sweep while the environment has no setting', async () => {
    const w = worldOf(root);
    writeFileSync(join(root, 'abandoned', 'cleanup-mode'), 'stop\n');
    const { deps, sleep } = depsOf(w, root, { env: {}, platform: 'linux' });
    await runAbandonedSweep(deps);
    expect(sleep).toHaveBeenCalledOnce();
  });

  it('a mode file that is broken falls back to the environment', async () => {
    const w = worldOf(root);
    writeFileSync(join(root, 'abandoned', 'cleanup-mode'), 'bogus\n');
    const { deps, sleep } = depsOf(w, root, { env, platform: 'linux' });
    await runAbandonedSweep(deps);
    expect(sleep).toHaveBeenCalledOnce();
  });

  it('reads the setting before each cycle, so a change of it applies from the next cycle', async () => {
    const w = worldOf(root);
    const live: NodeJS.ProcessEnv = { OMC_ABANDONED_CLEANUP: 'stop' };
    const { deps, sleep } = depsOf(w, root, {
      env: live,
      platform: 'linux',
      wait: async (ms) => {
        w.now += ms;
        if (w.now >= START + 25 * MINUTE) live.OMC_ABANDONED_CLEANUP = 'report';
        if (w.now >= START + 40 * MINUTE) delete live.OMC_ABANDONED_CLEANUP;
      },
    });
    await runAbandonedSweep(deps);
    expect(sleep).not.toHaveBeenCalled();
    expect(w.now).toBe(START + 40 * MINUTE);
  });
});
