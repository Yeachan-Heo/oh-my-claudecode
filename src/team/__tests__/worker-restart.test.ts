import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { removeWorkerContainer } from '../model-contract.js';
import { readRevisionedTeamConfig, saveTeamConfigAtRevision } from '../monitor.js';
import { assertHostRecordedLaunch, recordContainerLaunch } from '../container-launch-record.js';
import type {
  TeamConfig,
  TeamRecoveryAttempt,
  TeamScaleDownAttempt,
  TeamScaleUpAttempt,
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
  stopWorkerProvider,
  teamMutationBlocker,
  updateWorkerLaunch,
} from '../worker-restart.js';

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

describe('teamMutationBlocker', () => {
  it('blocks while recovery, scale-down or an uncommitted scale-up is active', () => {
    expect(teamMutationBlocker(config({ active_recovery: { phase: 'active' } as TeamRecoveryAttempt }))).toBe('team_mutation_busy');
    expect(teamMutationBlocker(config({ active_scale_down: { phase: 'draining' } as TeamScaleDownAttempt }))).toBe('team_mutation_busy');
    expect(teamMutationBlocker(config({ active_scale_up: scaleUp('effects') }))).toBe('team_mutation_busy');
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
    const result = await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: next });
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
  });

  it('a revision race is retried against the fresh config', async () => {
    vi.mocked(readRevisionedTeamConfig)
      .mockResolvedValueOnce({ config: config({ state_revision: 4 }), stateRevision: 4 })
      .mockResolvedValueOnce({ config: config({ state_revision: 5 }), stateRevision: 5 });
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const result = await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: next });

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
    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: next }))
      .toEqual({ ok: false, error: 'stale_state_revision' });
    expect(saveTeamConfigAtRevision).toHaveBeenCalledTimes(3);
  });

  it('container launch record is written before the config', async () => {
    const containerDesc = containerDescriptor();
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({ config: config(), stateRevision: 4 });
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(true);

    const result = await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: containerDesc });

    expect(result).toEqual({ ok: true });
    expect(recordContainerLaunch).toHaveBeenCalledWith(CWD, TEAM, 'worker-1', containerDesc);
    expect(vi.mocked(recordContainerLaunch).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(saveTeamConfigAtRevision).mock.invocationCallOrder[0]!);
  });

  it('changing only assigned_tasks on a container worker writes no launch record', async () => {
    const containerDesc = containerDescriptor();
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({
      config: config({ workers: [worker({ launch_descriptor: containerDesc })] }),
      stateRevision: 4,
    });
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(true);

    const result = await updateWorkerLaunch(TEAM, CWD, 'worker-1', { assigned_tasks: ['2'] });

    expect(result).toEqual({ ok: true });
    expect(assertHostRecordedLaunch).toHaveBeenCalledWith(containerDesc, TEAM, 'worker-1', CWD);
    expect(recordContainerLaunch).not.toHaveBeenCalled();
    const [savedConfig] = vi.mocked(saveTeamConfigAtRevision).mock.calls[0]!;
    expect(savedConfig.workers[0]!.assigned_tasks).toEqual(['2']);
  });

  it('a container launch that differs from the host record is refused before any write', async () => {
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({
      config: config({ workers: [worker({ launch_descriptor: containerDescriptor() })] }),
      stateRevision: 4,
    });
    vi.mocked(assertHostRecordedLaunch).mockImplementationOnce(() => {
      throw new Error('team_container_launch_unrecorded: team/worker-1');
    });

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { assigned_tasks: ['2'] }))
      .toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(recordContainerLaunch).not.toHaveBeenCalled();
  });

  it('a replaced launch of a tampered container worker is refused before the new launch is recorded', async () => {
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({
      config: config({ workers: [worker({ launch_descriptor: containerDescriptor() })] }),
      stateRevision: 4,
    });
    // The old descriptor and the change are both checked, and neither is recorded.
    vi.mocked(assertHostRecordedLaunch)
      .mockImplementationOnce(() => {
        throw new Error('team_container_launch_unrecorded: team/worker-1');
      })
      .mockImplementationOnce(() => {
        throw new Error('team_container_launch_unrecorded: team/worker-1');
      });

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: containerDescriptor() }))
      .toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(recordContainerLaunch).not.toHaveBeenCalled();
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
  });
});

describe('updateWorkerLaunch against the host launch registry', () => {
  const OLD = containerDescriptor();
  const NEW = { ...containerDescriptor(), args: ['run', '--name', 'y'] };
  const TAMPERED = { ...containerDescriptor(), args: ['run', '--privileged', '--name', 'x'] };
  const HOST = descriptor();
  let registry: WorkerLaunchDescriptor | undefined;

  // Models the record of one worker: a container launch must equal the recorded one, and a host launch needs a record
  // only once the registry holds one, as in the real check.
  beforeEach(() => {
    registry = OLD;
    vi.mocked(recordContainerLaunch).mockImplementation((_cwd, _team, _worker, launch) => {
      registry = launch;
    });
    vi.mocked(assertHostRecordedLaunch).mockImplementation((launch) => {
      if (launch.binary !== '/usr/bin/docker' && registry === undefined) return;
      if (registry === undefined || JSON.stringify(registry) !== JSON.stringify(launch)) {
        throw new Error('team_container_launch_unrecorded: team/worker-1');
      }
    });
  });

  afterEach(() => {
    vi.mocked(assertHostRecordedLaunch).mockReset();
    vi.mocked(recordContainerLaunch).mockReset();
  });

  function configWithWorker(launch: WorkerLaunchDescriptor | undefined): void {
    vi.mocked(readRevisionedTeamConfig).mockResolvedValue({
      config: config({ workers: [worker({ launch_descriptor: launch })] }),
      stateRevision: 4,
    });
  }

  it('a failed commit followed by a successful one ends with the registry on the new launch', async () => {
    configWithWorker(OLD);
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: NEW })).toEqual({ ok: true });
    expect(registry).toEqual(NEW);
  });

  it('three failed commits end with stale_state_revision and the registry back on the old launch', async () => {
    configWithWorker(OLD);
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(false);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: NEW }))
      .toEqual({ ok: false, error: 'stale_state_revision' });
    expect(registry).toEqual(OLD);
  });

  it('a commit that throws ends with config_commit_failed and the registry back on the old launch', async () => {
    configWithWorker(OLD);
    vi.mocked(saveTeamConfigAtRevision).mockRejectedValue(new Error('disk full'));

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: NEW }))
      .toEqual({ ok: false, error: 'config_commit_failed' });
    expect(registry).toEqual(OLD);
  });

  it('a block found by the next attempt ends with the registry back on the old launch', async () => {
    vi.mocked(readRevisionedTeamConfig)
      .mockResolvedValueOnce({ config: config({ workers: [worker({ launch_descriptor: OLD })] }), stateRevision: 4 })
      .mockResolvedValueOnce({
        config: config({ workers: [worker({ launch_descriptor: OLD })], active_recovery: { phase: 'ready' } as TeamRecoveryAttempt }),
        stateRevision: 4,
      });
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(false);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: NEW }))
      .toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(registry).toEqual(OLD);
  });

  it('a config whose old launch is recorded by an earlier crashed call commits the new launch', async () => {
    registry = NEW;
    configWithWorker(OLD);
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(true);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: NEW })).toEqual({ ok: true });
    expect(registry).toEqual(NEW);
    const [savedConfig] = vi.mocked(saveTeamConfigAtRevision).mock.calls[0]!;
    expect(savedConfig.workers[0]!.launch_descriptor).toEqual(NEW);
  });

  it('a tampered config launch is refused with no registry write and no commit', async () => {
    registry = OLD;
    configWithWorker(TAMPERED);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: NEW }))
      .toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(recordContainerLaunch).not.toHaveBeenCalled();
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(registry).toEqual(OLD);
  });

  it('a different old launch found by a later attempt is checked again and refused', async () => {
    vi.mocked(readRevisionedTeamConfig)
      .mockResolvedValueOnce({ config: config({ workers: [worker({ launch_descriptor: OLD })] }), stateRevision: 4 })
      .mockResolvedValueOnce({ config: config({ workers: [worker({ launch_descriptor: TAMPERED })] }), stateRevision: 5 });
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(false);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: NEW }))
      .toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(saveTeamConfigAtRevision).toHaveBeenCalledTimes(1);
    expect(registry).toEqual(OLD);
  });

  it('a host old launch is written back to the registry when the update fails after the container record', async () => {
    registry = undefined;
    configWithWorker(HOST);
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(false);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: NEW }))
      .toEqual({ ok: false, error: 'stale_state_revision' });
    expect(registry).toEqual(HOST);
  });

  it('a host old launch that a start could not run is left alone when the update fails', async () => {
    registry = OLD;
    configWithWorker(HOST);
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(false);

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: NEW }))
      .toEqual({ ok: false, error: 'stale_state_revision' });
    expect(registry).toEqual(NEW);
  });

  it('a failing registry restore does not replace the update result', async () => {
    configWithWorker(OLD);
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(false);
    vi.mocked(recordContainerLaunch).mockImplementation((_cwd, _team, _worker, launch) => {
      if (JSON.stringify(launch) === JSON.stringify(OLD)) throw new Error('disk full');
      registry = launch;
    });

    expect(await updateWorkerLaunch(TEAM, CWD, 'worker-1', { launch_descriptor: NEW }))
      .toEqual({ ok: false, error: 'stale_state_revision' });
  });
});
