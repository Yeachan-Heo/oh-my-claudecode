import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { removeWorkerContainer } from '../model-contract.js';
import { readRevisionedTeamConfig, saveTeamConfigAtRevision } from '../monitor.js';
import { assertHostRecordedLaunch, recordContainerLaunch } from '../container-launch-record.js';
import type {
  TeamConfig,
  TeamRecoveryAttempt,
  TeamScaleDownAttempt,
  TeamScaleUpAttempt,
  TeamSleepState,
  WorkerInfo,
  WorkerLaunchDescriptor,
} from '../types.js';
import {
  loadWorkerLaunchAttempt,
  observeWorkerLaunchProvider,
  terminateWorkerLaunchProvider,
  withWorkerLaunchAttemptFence,
  type WorkerLaunchAttempt,
} from '../worker-launch-ack.js';
import {
  checkCurrentLaunchRestartable,
  stopWorkerProvider,
  teamMutationBlocker,
  updateWorkerLaunch,
} from '../worker-restart.js';
import { currentProcessStartIdentity } from '../team-owner-epoch.js';
import { remoteSpecPath } from '../remote-launch.js';
import { REMOTE_ATTACH_ARGS } from '../remote-protocol.js';

vi.mock('../monitor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../monitor.js')>()),
  readRevisionedTeamConfig: vi.fn(),
  saveTeamConfigAtRevision: vi.fn(),
}));

vi.mock('../team-instance.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-instance.js')>()),
  withTeamInstanceLifecycleLock: async <T>(_cwd: string, _teamName: string, fn: () => Promise<T> | T) => await fn(),
}));

vi.mock('../container-launch-record.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../container-launch-record.js')>()),
  assertHostRecordedLaunch: vi.fn(),
  recordContainerLaunch: vi.fn(),
}));

vi.mock('../model-contract.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../model-contract.js')>()),
  removeWorkerContainer: vi.fn(),
}));

vi.mock('../worker-launch-ack.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker-launch-ack.js')>()),
  loadWorkerLaunchAttempt: vi.fn(),
  observeWorkerLaunchProvider: vi.fn(),
  terminateWorkerLaunchProvider: vi.fn(),
  withWorkerLaunchAttemptFence: vi.fn(),
}));

const TEAM = 'team';
const CWD = '/repo';
const attempt = { attempt_id: 'att-1' } as WorkerLaunchAttempt;

function descriptor(binary = 'codex'): WorkerLaunchDescriptor {
  return { schema_version: 1, provider: 'codex', model: null, binary, args: ['--flag'] };
}

function containerDescriptor(): WorkerLaunchDescriptor {
  return { schema_version: 1, provider: 'codex', model: null, binary: '/usr/bin/docker', args: ['run', '--name', 'x'] };
}

/** The launch of a remote worker's panel for worker-1, on the given binary: the shape buildRemoteLaunchDescriptor gives. */
function panelDescriptor(binary: string): WorkerLaunchDescriptor {
  return {
    schema_version: 1,
    provider: 'codex',
    model: null,
    binary,
    args: ['cli.cjs', ...REMOTE_ATTACH_ARGS, remoteSpecPath(CWD, TEAM, 'worker-1')],
  };
}

function worker(overrides: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    name: 'worker-1',
    index: 1,
    role: 'executor',
    worker_cli: 'codex',
    assigned_tasks: ['1'],
    pane_id: '%1',
    launch_attempt_id: 'att-1',
    launch_descriptor: descriptor(),
    ...overrides,
  };
}

function config(overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name: TEAM,
    instance_id: 'instance-1',
    task: 'task',
    agent_type: 'codex',
    worker_launch_mode: 'interactive',
    worker_count: 1,
    max_workers: 20,
    workers: [worker()],
    created_at: '2026-12-31T00:00:00.000Z',
    tmux_session: 'session',
    next_task_id: 2,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    leader_cwd: CWD,
    state_revision: 4,
    ...overrides,
  };
}

let killSpy: MockInstance<typeof process.kill>;

beforeEach(() => {
  vi.clearAllMocks();
  killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw new Error('unexpected signal');
  });
  vi.mocked(loadWorkerLaunchAttempt).mockResolvedValue(attempt);
  vi.mocked(terminateWorkerLaunchProvider).mockResolvedValue(true);
  vi.mocked(withWorkerLaunchAttemptFence).mockImplementation(async (_attempt, fn) => ({ ok: true, value: await fn() }));
});

afterEach(() => {
  killSpy.mockRestore();
  vi.useRealTimers();
});

function scaleUp(phase: TeamScaleUpAttempt['phase']): TeamScaleUpAttempt {
  return { operation_id: 'op-1', phase } as TeamScaleUpAttempt;
}

/** A scale-up fence whose owner is the given process. */
function ownedScaleUp(
  phase: TeamScaleUpAttempt['phase'],
  owner: { pid: number; process_started_at: string },
): TeamScaleUpAttempt {
  return { ...scaleUp(phase), ...owner };
}

const UNCOMMITTED_SCALE_UP_PHASES: TeamScaleUpAttempt['phase'][] = ['reserved', 'effects', 'failed'];
/** A pid that no process of the test run holds; the kill spy decides whether it is alive. */
const DEAD_PID = 424242;

/** The start identity of this test process, the only identity a live owner record can match. */
function ownIdentity(): string {
  const identity = currentProcessStartIdentity();
  if (identity === null) throw new Error('process start identity is unavailable on this platform');
  return identity;
}

function processError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

const SLEEP_PHASES: TeamSleepState['phase'][] = ['stopping', 'partial', 'asleep', 'waking'];

function sleeping(phase: TeamSleepState['phase']): TeamSleepState {
  return {
    phase,
    reason: 'user',
    owner: { pid: 1, process_started_at: '2026-12-31T00:00:00.000Z' },
    requested_at: '2026-12-31T00:00:00.000Z',
    updated_at: '2026-12-31T00:00:00.000Z',
  };
}

describe('teamMutationBlocker', () => {
  it('blocks while recovery, scale-down or an uncommitted scale-up is active', () => {
    expect(teamMutationBlocker(config({ active_recovery: { phase: 'active' } as TeamRecoveryAttempt }))).toBe('team_mutation_busy');
    expect(teamMutationBlocker(config({ active_scale_down: { phase: 'draining' } as TeamScaleDownAttempt }))).toBe('team_mutation_busy');
    expect(teamMutationBlocker(config({ active_scale_up: scaleUp('effects') }))).toBe('team_mutation_busy');
  });

  it.each(SLEEP_PHASES)('blocks in sleep phase %s', phase => {
    expect(teamMutationBlocker(config({ sleep: sleeping(phase) }))).toBe('team_mutation_busy');
  });

  it.each(UNCOMMITTED_SCALE_UP_PHASES)('does not block on a %s scale-up whose owner process is dead', phase => {
    killSpy.mockImplementation(() => {
      throw processError('ESRCH');
    });
    const owner = { pid: DEAD_PID, process_started_at: ownIdentity() };
    expect(teamMutationBlocker(config({ active_scale_up: ownedScaleUp(phase, owner) }))).toBeNull();
  });

  it.each(UNCOMMITTED_SCALE_UP_PHASES)('blocks on a %s scale-up whose owner process is alive', phase => {
    killSpy.mockReturnValue(true);
    const owner = { pid: process.pid, process_started_at: ownIdentity() };
    expect(teamMutationBlocker(config({ active_scale_up: ownedScaleUp(phase, owner) }))).toBe('team_mutation_busy');
  });

  it('blocks on a scale-up whose owner state is unknown: a permission error or a malformed identity', () => {
    killSpy.mockImplementation(() => {
      throw processError('EPERM');
    });
    expect(teamMutationBlocker(config({
      active_scale_up: ownedScaleUp('effects', { pid: DEAD_PID, process_started_at: ownIdentity() }),
    }))).toBe('team_mutation_busy');

    killSpy.mockImplementation(() => {
      throw processError('ESRCH');
    });
    expect(teamMutationBlocker(config({
      active_scale_up: ownedScaleUp('effects', { pid: DEAD_PID, process_started_at: 'malformed' }),
    }))).toBe('team_mutation_busy');
  });

  it('does not block on a scale-down whose owner process is dead', () => {
    killSpy.mockImplementation(() => {
      throw processError('ESRCH');
    });
    const scaleDown = { phase: 'draining', pid: DEAD_PID, process_started_at: ownIdentity() } as TeamScaleDownAttempt;
    expect(teamMutationBlocker(config({ active_scale_down: scaleDown }))).toBeNull();
  });

  it('blocks on a scale-down whose owner process is alive', () => {
    killSpy.mockReturnValue(true);
    const scaleDown = { phase: 'draining', pid: process.pid, process_started_at: ownIdentity() } as TeamScaleDownAttempt;
    expect(teamMutationBlocker(config({ active_scale_down: scaleDown }))).toBe('team_mutation_busy');
  });

  it('allows a committed scale-up and reports a shutting-down or stopped team', () => {
    expect(teamMutationBlocker(config({ active_scale_up: scaleUp('committed') }))).toBeNull();
    expect(teamMutationBlocker(config({ lifecycle_state: 'shutting_down' }))).toBe('team_shutting_down');
    expect(teamMutationBlocker(config({ lifecycle_state: 'stopped' }))).toBe('team_shutting_down');
  });
});

describe('stopWorkerProvider', () => {
  it('busy team returns team_mutation_busy without any process call', async () => {
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({
      config: config({ active_scale_up: scaleUp('effects') }),
      stateRevision: 4,
    });
    const result = await stopWorkerProvider(TEAM, CWD, config(), worker());
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(observeWorkerLaunchProvider).not.toHaveBeenCalled();
    expect(terminateWorkerLaunchProvider).not.toHaveBeenCalled();
    expect(removeWorkerContainer).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  it.each(SLEEP_PHASES)('sleeping team in phase %s returns team_mutation_busy without any process call', async phase => {
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({ config: config({ sleep: sleeping(phase) }), stateRevision: 4 });
    const result = await stopWorkerProvider(TEAM, CWD, config(), worker());
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(loadWorkerLaunchAttempt).not.toHaveBeenCalled();
    expect(observeWorkerLaunchProvider).not.toHaveBeenCalled();
    expect(terminateWorkerLaunchProvider).not.toHaveBeenCalled();
    expect(removeWorkerContainer).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('a scale-up whose owner process is dead does not refuse the stop of a dead provider', async () => {
    killSpy.mockImplementation(() => {
      throw processError('ESRCH');
    });
    const owner = { pid: DEAD_PID, process_started_at: ownIdentity() };
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({
      config: config({ active_scale_up: ownedScaleUp('effects', owner) }),
      stateRevision: 4,
    });
    vi.mocked(observeWorkerLaunchProvider).mockResolvedValue('dead');
    expect(await stopWorkerProvider(TEAM, CWD, config(), worker())).toEqual({ ok: true });
    expect(terminateWorkerLaunchProvider).not.toHaveBeenCalled();
  });

  it('dead provider is accepted without sending a signal', async () => {
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({ config: config(), stateRevision: 4 });
    vi.mocked(observeWorkerLaunchProvider).mockResolvedValue('dead');
    const result = await stopWorkerProvider(TEAM, CWD, config(), worker());
    expect(result).toEqual({ ok: true });
    expect(terminateWorkerLaunchProvider).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('unknown provider state, or a missing launch receipt, refuses the stop', async () => {
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({ config: config(), stateRevision: 4 });
    vi.mocked(observeWorkerLaunchProvider).mockResolvedValue('unknown');
    expect(await stopWorkerProvider(TEAM, CWD, config(), worker())).toEqual({ ok: false, error: 'worker_liveness_unknown' });

    vi.mocked(loadWorkerLaunchAttempt).mockResolvedValue(null);
    expect(await stopWorkerProvider(TEAM, CWD, config(), worker())).toEqual({ ok: false, error: 'worker_liveness_unknown' });

    expect(terminateWorkerLaunchProvider).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('alive provider succeeds only once it is observed dead', async () => {
    vi.useFakeTimers();
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({ config: config(), stateRevision: 4 });
    vi.mocked(observeWorkerLaunchProvider)
      .mockResolvedValueOnce('alive')
      .mockResolvedValueOnce('alive')
      .mockResolvedValueOnce('dead');
    const pending = stopWorkerProvider(TEAM, CWD, config(), worker());
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ ok: true });
    expect(terminateWorkerLaunchProvider).toHaveBeenCalledTimes(1);
    expect(observeWorkerLaunchProvider).toHaveBeenCalledTimes(3);
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('provider that never dies is reported as unverified after the deadline', async () => {
    vi.useFakeTimers();
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({ config: config(), stateRevision: 4 });
    vi.mocked(observeWorkerLaunchProvider).mockResolvedValue('alive');
    const pending = stopWorkerProvider(TEAM, CWD, config(), worker());
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ ok: false, error: 'worker_stop_unverified' });
    expect(terminateWorkerLaunchProvider).toHaveBeenCalledTimes(1);
  });

  it('container worker is removed after its provider is terminated', async () => {
    vi.useFakeTimers();
    const containerWorker = worker({ launch_descriptor: containerDescriptor() });
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({ config: config(), stateRevision: 4 });
    vi.mocked(observeWorkerLaunchProvider).mockResolvedValueOnce('alive').mockResolvedValueOnce('dead');
    const pending = stopWorkerProvider(TEAM, CWD, config(), containerWorker);
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ ok: true });
    expect(removeWorkerContainer).toHaveBeenCalledWith(containerWorker.launch_descriptor, TEAM, 'worker-1', CWD);
    expect(vi.mocked(terminateWorkerLaunchProvider).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(removeWorkerContainer).mock.invocationCallOrder[0]!);
  });

  it('dead container worker is stopped only after its container is removed', async () => {
    const containerWorker = worker({ launch_descriptor: containerDescriptor() });
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({ config: config(), stateRevision: 4 });
    vi.mocked(observeWorkerLaunchProvider).mockResolvedValue('dead');
    const result = await stopWorkerProvider(TEAM, CWD, config(), containerWorker);
    expect(result).toEqual({ ok: true });
    expect(removeWorkerContainer).toHaveBeenCalledWith(containerWorker.launch_descriptor, TEAM, 'worker-1', CWD);
    expect(terminateWorkerLaunchProvider).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('dead container worker whose container cannot be removed is reported unverified', async () => {
    const containerWorker = worker({ launch_descriptor: containerDescriptor() });
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({ config: config(), stateRevision: 4 });
    vi.mocked(observeWorkerLaunchProvider).mockResolvedValue('dead');
    vi.mocked(removeWorkerContainer).mockImplementationOnce(() => {
      throw new Error('team_container_remove_failed: team-worker-1');
    });
    const result = await stopWorkerProvider(TEAM, CWD, config(), containerWorker);
    expect(result).toEqual({ ok: false, error: 'worker_stop_unverified' });
    expect(removeWorkerContainer).toHaveBeenCalledTimes(1);
  });
});

describe('updateWorkerLaunch', () => {
  const next = descriptor('codex-next');

  it('busy team is refused before any write', async () => {
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({
      config: config({ active_recovery: { phase: 'ready' } as TeamRecoveryAttempt }),
      stateRevision: 4,
    });
    const result = await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: descriptor(), to: next } });
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
  });

  it.each(SLEEP_PHASES)('sleeping team in phase %s is refused before any write or container record', async phase => {
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({ config: config({ sleep: sleeping(phase) }), stateRevision: 4 });
    const result = await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: descriptor(), to: containerDescriptor() } });
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(recordContainerLaunch).not.toHaveBeenCalled();
  });

  it('a revision race is retried against the fresh config', async () => {
    vi.mocked(readRevisionedTeamConfig)
      .mockResolvedValueOnce({ config: config({ state_revision: 4 }), stateRevision: 4 })
      .mockResolvedValueOnce({ config: config({ state_revision: 5 }), stateRevision: 5 });
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const result = await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: descriptor(), to: next } });

    expect(result).toEqual({ ok: true });
    expect(readRevisionedTeamConfig).toHaveBeenCalledTimes(2);
    expect(saveTeamConfigAtRevision).toHaveBeenCalledTimes(2);
    const [savedConfig, expectedRevision] = vi.mocked(saveTeamConfigAtRevision).mock.calls[1]!;
    expect(expectedRevision).toBe(5);
    expect(savedConfig.state_revision).toBe(6);
    expect(savedConfig.workers[0]!.launch_descriptor).toEqual(next);
  });

  it('three revision races end with stale_state_revision', async () => {
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({ config: config(), stateRevision: 4 });
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(false);
    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: descriptor(), to: next } }))
      .toEqual({ ok: false, error: 'stale_state_revision' });
    expect(saveTeamConfigAtRevision).toHaveBeenCalledTimes(3);
  });

  it('container launch is recorded next to the current launch before the config, and alone after it', async () => {
    const containerDesc = containerDescriptor();
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({ config: config(), stateRevision: 4 });
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(true);

    const result = await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: descriptor(), to: containerDesc } });

    expect(result).toEqual({ ok: true });
    const records = vi.mocked(recordContainerLaunch).mock.calls;
    expect(records).toHaveLength(2);
    expect(records[0]).toEqual([CWD, TEAM, 'worker-1', containerDesc, descriptor()]);
    expect(records[1]).toEqual([CWD, TEAM, 'worker-1', containerDesc]);
    const order = vi.mocked(recordContainerLaunch).mock.invocationCallOrder;
    const save = vi.mocked(saveTeamConfigAtRevision).mock.invocationCallOrder[0]!;
    expect(order[0]!).toBeLessThan(save);
    expect(order[1]!).toBeGreaterThan(save);
  });

  it('changing only assigned_tasks on a container worker checks and writes no launch record', async () => {
    const containerDesc = containerDescriptor();
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({
      config: config({ workers: [worker({ launch_descriptor: containerDesc })] }),
      stateRevision: 4,
    });
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(true);

    const result = await updateWorkerLaunch(TEAM, CWD, 'worker-1', { add_assigned_tasks: ['2'] });

    expect(result).toEqual({ ok: true });
    expect(assertHostRecordedLaunch).not.toHaveBeenCalled();
    expect(recordContainerLaunch).not.toHaveBeenCalled();
    const [savedConfig] = vi.mocked(saveTeamConfigAtRevision).mock.calls[0]!;
    expect(savedConfig.workers[0]!.assigned_tasks).toEqual(['2', '1']);
  });

  it('keeps an assigned task that another writer added after the first read', async () => {
    vi.mocked(readRevisionedTeamConfig)
      .mockResolvedValueOnce({ config: config(), stateRevision: 4 })
      .mockResolvedValueOnce({
        config: config({ state_revision: 5, workers: [worker({ assigned_tasks: ['1', '7'] })] }),
        stateRevision: 5,
      });
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { add_assigned_tasks: ['2'] })).toEqual({ ok: true });
    const [savedConfig] = vi.mocked(saveTeamConfigAtRevision).mock.calls[1]!;
    expect(savedConfig.workers[0]!.assigned_tasks).toEqual(['2', '1', '7']);
  });
});

describe('updateWorkerLaunch against the host launch registry', () => {
  const OLD = containerDescriptor();
  const NEW = { ...containerDescriptor(), args: ['run', '--name', 'y'] };
  const TAMPERED = { ...containerDescriptor(), args: ['run', '--privileged', '--name', 'x'] };
  const HOST = descriptor();
  const REMOTE: NonNullable<WorkerInfo['remote']> = {
    host: 'build',
    workspace: '/srv/app',
    worker_id: 'team-worker-1-0123456789abcdef',
  };
  // The launches the registry holds for the worker: none, or one or two, as the real record keeps them.
  let registry: WorkerLaunchDescriptor[] | undefined;
  let stored: { config: TeamConfig; stateRevision: number };

  // Models the team config: a save lands only at the revision it was read at, and a read returns the last saved config.
  // Models the launch registry of one worker: a record replaces the held launches with the launch and the optional
  // alsoAccept. A container launch must be one of the held launches; a host launch needs a record only once the registry
  // holds one, as in the real check.
  const same = (a: WorkerLaunchDescriptor, b: WorkerLaunchDescriptor): boolean => JSON.stringify(a) === JSON.stringify(b);
  beforeEach(() => {
    registry = [OLD];
    stored = { config: config({ workers: [worker({ launch_descriptor: OLD })] }), stateRevision: 4 };
    vi.mocked(readRevisionedTeamConfig).mockImplementation(async () => stored);
    vi.mocked(saveTeamConfigAtRevision).mockImplementation(async (next, expectedRevision) => {
      if (expectedRevision !== stored.stateRevision) return false;
      stored = { config: next, stateRevision: expectedRevision + 1 };
      return true;
    });
    vi.mocked(recordContainerLaunch).mockImplementation((_cwd, _team, _worker, launch, alsoAccept) => {
      registry = alsoAccept === undefined ? [launch] : [launch, alsoAccept];
    });
    vi.mocked(assertHostRecordedLaunch).mockImplementation((launch) => {
      if (launch.binary !== '/usr/bin/docker' && registry === undefined) return;
      if (!registry?.some(recorded => same(recorded, launch))) {
        throw new Error('team_container_launch_unrecorded: team/worker-1');
      }
    });
  });

  afterEach(() => {
    vi.mocked(readRevisionedTeamConfig).mockReset();
    vi.mocked(saveTeamConfigAtRevision).mockReset();
    vi.mocked(recordContainerLaunch).mockReset();
    vi.mocked(assertHostRecordedLaunch).mockReset();
  });

  function configWithWorker(launch: WorkerLaunchDescriptor | undefined): void {
    stored = { config: config({ workers: [worker({ launch_descriptor: launch })] }), stateRevision: 4 };
  }

  it('a false save followed by a true save ends ok with the registry on the new launch alone', async () => {
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValueOnce(false);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: OLD, to: NEW } })).toEqual({ ok: true });
    expect(saveTeamConfigAtRevision).toHaveBeenCalledTimes(2);
    expect(vi.mocked(recordContainerLaunch).mock.calls.map(call => call[4])).toEqual([OLD, OLD, undefined]);
    expect(registry).toEqual([NEW]);
    expect(stored.config.workers[0]!.launch_descriptor).toEqual(NEW);
  });

  it('three false saves end with stale_state_revision and the registry accepts both the old and the new launch', async () => {
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(false);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: OLD, to: NEW } }))
      .toEqual({ ok: false, error: 'stale_state_revision' });
    expect(saveTeamConfigAtRevision).toHaveBeenCalledTimes(3);
    expect(recordContainerLaunch).toHaveBeenCalledTimes(3);
    expect(registry).toEqual([NEW, OLD]);
    expect(() => assertHostRecordedLaunch(OLD, TEAM, 'worker-1', CWD)).not.toThrow();
    expect(() => assertHostRecordedLaunch(NEW, TEAM, 'worker-1', CWD)).not.toThrow();
  });

  it('a save that throws ends with config_commit_failed and the registry still accepts the old launch', async () => {
    vi.mocked(saveTeamConfigAtRevision).mockRejectedValue(new Error('disk full'));

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: OLD, to: NEW } }))
      .toEqual({ ok: false, error: 'config_commit_failed' });
    expect(recordContainerLaunch).toHaveBeenCalledTimes(1);
    expect(registry).toEqual([NEW, OLD]);
    expect(() => assertHostRecordedLaunch(OLD, TEAM, 'worker-1', CWD)).not.toThrow();
  });

  it('a registry that holds only the new launch, while the config holds the old one, is refused with no write', async () => {
    registry = [NEW];

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: OLD, to: NEW } }))
      .toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(recordContainerLaunch).not.toHaveBeenCalled();
    expect(registry).toEqual([NEW]);
    expect(stored.config.workers[0]!.launch_descriptor).toEqual(OLD);
  });

  it('a launch the caller did not read is refused with no write', async () => {
    configWithWorker(NEW);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: OLD, to: TAMPERED } }))
      .toEqual({ ok: false, error: 'stale_state_revision' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(recordContainerLaunch).not.toHaveBeenCalled();
    expect(stored.config.workers[0]!.launch_descriptor).toEqual(NEW);
  });

  it('a failed record before the config write is refused with the config untouched', async () => {
    vi.mocked(recordContainerLaunch).mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: OLD, to: NEW } }))
      .toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(stored.config.workers[0]!.launch_descriptor).toEqual(OLD);
    expect(registry).toEqual([OLD]);
  });

  it('a failed record after the config write still ends ok, and the registry accepts the new launch', async () => {
    const recordLaunch = vi.mocked(recordContainerLaunch).getMockImplementation()!;
    vi.mocked(recordContainerLaunch)
      .mockImplementationOnce(recordLaunch)
      .mockImplementationOnce(() => {
        throw new Error('disk full');
      });

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: OLD, to: NEW } })).toEqual({ ok: true });
    expect(stored.config.workers[0]!.launch_descriptor).toEqual(NEW);
    expect(registry).toEqual([NEW, OLD]);
  });

  it('a worker without a current launch records the new launch alone, before and after the config write', async () => {
    configWithWorker(undefined);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: undefined, to: NEW } })).toEqual({ ok: true });
    expect(vi.mocked(recordContainerLaunch).mock.calls).toEqual([
      [CWD, TEAM, 'worker-1', NEW],
      [CWD, TEAM, 'worker-1', NEW],
    ]);
    expect(registry).toEqual([NEW]);
  });

  it('a config launch that the registry does not record, changed to the same launch, is refused with no write', async () => {
    configWithWorker(TAMPERED);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: TAMPERED, to: TAMPERED } }))
      .toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(recordContainerLaunch).not.toHaveBeenCalled();
    expect(registry).toEqual([OLD]);
  });

  it('a config launch that the registry does not record, changed to a launch it does not record either, is refused with no write', async () => {
    configWithWorker(TAMPERED);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: TAMPERED, to: NEW } }))
      .toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(recordContainerLaunch).not.toHaveBeenCalled();
    expect(registry).toEqual([OLD]);
  });

  it('a host launch in a team with a registry that does not record it is refused with no write', async () => {
    configWithWorker(HOST);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: HOST, to: NEW } }))
      .toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(recordContainerLaunch).not.toHaveBeenCalled();
    expect(registry).toEqual([OLD]);
  });

  it('a host launch in a team without a registry is replaced, and the new container launch is recorded', async () => {
    registry = undefined;
    configWithWorker(HOST);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: HOST, to: NEW } })).toEqual({ ok: true });
    expect(vi.mocked(recordContainerLaunch).mock.calls[0]![4]).toEqual(HOST);
    expect(registry).toEqual([NEW]);
  });

  it('after a process death left both the old and the new launch recorded, a further change ends ok', async () => {
    const THIRD = { ...containerDescriptor(), args: ['run', '--name', 'z'] };
    registry = [NEW, OLD];
    configWithWorker(OLD);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: OLD, to: THIRD } })).toEqual({ ok: true });
    expect(stored.config.workers[0]!.launch_descriptor).toEqual(THIRD);
    expect(registry).toEqual([THIRD]);
  });

  it('changing only assigned_tasks writes no launch record and leaves the registry alone', async () => {
    configWithWorker(OLD);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { add_assigned_tasks: ['2'] })).toEqual({ ok: true });
    expect(recordContainerLaunch).not.toHaveBeenCalled();
    expect(registry).toEqual([OLD]);
    expect(stored.config.workers[0]!.assigned_tasks).toEqual(['2', '1']);
  });

  it.each([
    ['local', 'node'],
    ['container', '/usr/bin/docker'],
  ])('refuses the launch of a %s worker that has the shape of a remote panel, with no write', async (_kind, binary) => {
    const panel = panelDescriptor(binary);
    stored = { config: config({ workers: [worker({ launch_descriptor: panel })] }), stateRevision: 4 };

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: panel, to: NEW } }))
      .toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(recordContainerLaunch).not.toHaveBeenCalled();
    expect(stored.config.workers[0]!.launch_descriptor).toEqual(panel);
  });

  it('accepts the launch of a remote worker whose launch is its remote panel', async () => {
    const panel = panelDescriptor('node');
    stored = { config: config({ workers: [worker({ launch_descriptor: panel, remote: REMOTE })] }), stateRevision: 4 };

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch: { from: panel, to: NEW } })).toEqual({ ok: true });
    expect(stored.config.workers[0]!.launch_descriptor).toEqual(NEW);
  });

  it('records the launch at the leader directory when the command runs from another directory', async () => {
    configWithWorker(OLD);

    expect(await updateWorkerLaunch(TEAM, '/elsewhere/worktree', 'worker-1', { launch: { from: OLD, to: NEW } }))
      .toEqual({ ok: true });
    expect(vi.mocked(recordContainerLaunch).mock.calls.map(call => call[0])).toEqual([CWD, CWD]);
  });

  it('refuses a current launch the registry does not record, before any reopen, with no write', () => {
    configWithWorker(TAMPERED);

    expect(checkCurrentLaunchRestartable(TEAM, CWD, stored.config, stored.config.workers[0]!))
      .toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(recordContainerLaunch).not.toHaveBeenCalled();
  });

  it('accepts a current launch the registry records', () => {
    configWithWorker(OLD);

    expect(checkCurrentLaunchRestartable(TEAM, CWD, stored.config, stored.config.workers[0]!)).toEqual({ ok: true });
    expect(assertHostRecordedLaunch).toHaveBeenCalledWith(OLD, TEAM, 'worker-1', CWD);
  });

  it('a worker without a current launch passes the check without reading the registry', () => {
    configWithWorker(undefined);

    expect(checkCurrentLaunchRestartable(TEAM, CWD, stored.config, stored.config.workers[0]!)).toEqual({ ok: true });
    expect(assertHostRecordedLaunch).not.toHaveBeenCalled();
  });

  it('reads the registry at the leader directory, not at the directory the check runs from', () => {
    configWithWorker(OLD);

    checkCurrentLaunchRestartable(TEAM, '/elsewhere/worktree', stored.config, stored.config.workers[0]!);
    expect(assertHostRecordedLaunch).toHaveBeenCalledWith(OLD, TEAM, 'worker-1', CWD);
  });
});
