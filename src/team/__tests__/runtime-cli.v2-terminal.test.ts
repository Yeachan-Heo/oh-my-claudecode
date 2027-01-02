import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { main, runPersistentRecoveryOwnerLoop } from '../runtime-cli.js';
import { monitorTeamV2, shutdownTeamV2, startTeamV2, type TeamSnapshotV2 } from '../runtime-v2.js';
import { waitForSentinelReadiness } from '../sentinel-gate.js';
import { readTeamEventsByType } from '../events.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { publishOwnerEpoch } from '../team-owner-epoch.js';
import { requestOwnerShutdown } from '../runtime-owner-shutdown.js';
import { createTeamInstanceBinding, reserveTeamInstance } from '../team-instance.js';
import { readTeamEvents } from '../events.js';
import * as tmux from '../tmux-session.js';

vi.mock('../runtime-v2.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../runtime-v2.js')>()),
  startTeamV2: vi.fn(),
  monitorTeamV2: vi.fn(),
  shutdownTeamV2: vi.fn(),
}));

vi.mock('../sentinel-gate.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../sentinel-gate.js')>()),
  waitForSentinelReadiness: vi.fn(),
}));

const TEAM = 'terminal-team';
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';

class ExitSignal extends Error {
  constructor(readonly code: string | number | null | undefined) {
    super(`exit:${code}`);
  }
}

let cwd: string;
let previousHome: string | undefined;
let stderr: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'runtime-cli-terminal-'));
  previousHome = process.env.HOME;
  process.env.HOME = cwd;
  stderr = '';
  vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
    throw new ExitSignal(code);
  }) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as never);
  vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
  vi.mocked(startTeamV2).mockResolvedValue({
    teamName: TEAM,
    sessionName: 'terminal-session',
    instanceId: INSTANCE_ID,
    ownsWindow: false,
    config: { leader_pane_id: '', workers: [] },
  } as unknown as Awaited<ReturnType<typeof startTeamV2>>);
  vi.mocked(shutdownTeamV2).mockResolvedValue({ outcome: 'cleaned', reason: 'test' } as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(cwd, { recursive: true, force: true });
});

function ownerConfig(revision: number): string {
  const owner = {
    epoch: 2, nonce: 'successor', pid: process.pid, process_started_at: 'linux:1', created_at: new Date().toISOString(),
  };
  return JSON.stringify({
    name: TEAM, instance_id: INSTANCE_ID, task: 'terminal test', agent_type: 'claude', worker_launch_mode: 'interactive',
    worker_count: 0, max_workers: 20, workers: [], created_at: new Date().toISOString(), tmux_session: `${TEAM}:0`,
    next_task_id: 1, lifecycle_state: 'active', state_revision: revision, runtime_owner_epoch: owner,
    active_recovery: {
      request_id: 'bootstrap-intent', recovery_id: 'bootstrap-recovery', worker_name: 'worker-1', owner_epoch: 2,
      owner_nonce: 'successor', phase: 'reserved', state_revision: revision,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    },
  });
}

async function writeTeam(): Promise<void> {
  await reserveTeamInstance({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
  const configPath = absPath(cwd, TeamPaths.config(TEAM));
  mkdirSync(join(configPath, '..'), { recursive: true });
  writeFileSync(configPath, ownerConfig(1));
}

/** A worker whose pane is still open while its provider has exited. */
function deadProviderWorker(): unknown {
  return {
    name: 'worker-1', alive: true, liveness: 'alive', providerLiveness: 'dead', status: { state: 'working' },
    heartbeat: null, assignedTasks: [], turnsWithoutProgress: 0,
  };
}

function snapshot(
  counts: { pending: number; blocked: number; in_progress: number; completed: number; failed: number },
  phase: string,
  workers: unknown[] = [],
): TeamSnapshotV2 {
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return {
    teamName: TEAM,
    phase,
    workers,
    tasks: { total, ...counts, items: [] },
    allTasksTerminal: counts.pending === 0 && counts.blocked === 0 && counts.in_progress === 0,
    deadWorkers: [],
    nonReportingWorkers: [],
    recommendations: [],
    performance: { total_ms: 1 },
  } as unknown as TeamSnapshotV2;
}

/** Runs the real main() loop and returns the exit code it requested, or 'returned'. */
async function runMain(): Promise<unknown> {
  const input = JSON.stringify({
    teamName: TEAM,
    agentTypes: ['claude'],
    tasks: [{ subject: 'first' }, { subject: 'second' }],
    cwd,
    instanceId: INSTANCE_ID,
    pollIntervalMs: 1,
    sentinelGateTimeoutMs: 1,
    sentinelGatePollIntervalMs: 1,
  });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([Buffer.from(input)]) as unknown as typeof process.stdin);
  try {
    await main();
    return 'returned';
  } catch (error) {
    if (error instanceof ExitSignal) return error.code;
    throw error;
  }
}

describe('runtime-cli v2 terminal decision', () => {
  it('runs the sentinel gate before completing when task counts report completion', async () => {
    await writeTeam();
    vi.mocked(monitorTeamV2).mockResolvedValue(snapshot({ pending: 0, blocked: 0, in_progress: 0, completed: 2, failed: 0 }, 'completed'));
    vi.mocked(waitForSentinelReadiness).mockResolvedValue({ ready: false, blockers: ['sentinel: test blocker'], skipped: false, timedOut: false, elapsedMs: 0, attempts: 1 });

    expect(await runMain()).toBe(1);
    expect(waitForSentinelReadiness).toHaveBeenCalledTimes(1);
    expect(stderr).toContain('Sentinel gate blocked');
  });

  it('completes without the sentinel gate when the gate is disabled (default)', async () => {
    await writeTeam();
    const actualGate = await vi.importActual<typeof import('../sentinel-gate.js')>('../sentinel-gate.js');
    vi.mocked(waitForSentinelReadiness).mockImplementation(actualGate.waitForSentinelReadiness);
    vi.mocked(monitorTeamV2).mockResolvedValue(snapshot({ pending: 0, blocked: 0, in_progress: 0, completed: 2, failed: 0 }, 'completed'));

    expect(await runMain()).toBe(0);
    expect(stderr).not.toContain('Sentinel gate blocked');
  });

  it('writes one leader nudge for an unchanged reason when a dead provider does not count as alive', async () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', '1');
    await writeTeam();
    const stalled = snapshot({ pending: 2, blocked: 0, in_progress: 0, completed: 0, failed: 0 }, 'executing', [deadProviderWorker()]);
    vi.mocked(monitorTeamV2)
      .mockResolvedValueOnce(stalled)
      .mockResolvedValueOnce(stalled)
      .mockResolvedValue(snapshot({ pending: 0, blocked: 0, in_progress: 0, completed: 2, failed: 0 }, 'completed'));
    vi.mocked(waitForSentinelReadiness).mockResolvedValue({ ready: true, blockers: [], skipped: false, timedOut: false, elapsedMs: 0, attempts: 1 });

    expect(await runMain()).toBe(0);
    expect(stderr).toContain('leader_next_action=launch-new-team');
    const nudges = await readTeamEventsByType(TEAM, 'team_leader_nudge', cwd);
    expect(nudges.filter((event) => event.reason?.startsWith('no_alive_workers'))).toHaveLength(1);
  });

  it('waits for the team without the switch when a dead provider still has a live pane', async () => {
    vi.stubEnv('OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', undefined);
    await writeTeam();
    const stalled = snapshot({ pending: 2, blocked: 0, in_progress: 0, completed: 0, failed: 0 }, 'executing', [deadProviderWorker()]);
    vi.mocked(monitorTeamV2)
      .mockResolvedValueOnce(stalled)
      .mockResolvedValueOnce(stalled)
      .mockResolvedValue(snapshot({ pending: 0, blocked: 0, in_progress: 0, completed: 2, failed: 0 }, 'completed'));
    vi.mocked(waitForSentinelReadiness).mockResolvedValue({ ready: true, blockers: [], skipped: false, timedOut: false, elapsedMs: 0, attempts: 1 });

    expect(await runMain()).toBe(0);
    expect(stderr).toContain('leader_next_action=wait-for-team');
    const nudges = await readTeamEventsByType(TEAM, 'team_leader_nudge', cwd);
    expect(nudges.filter((event) => event.reason?.startsWith('no_alive_workers'))).toHaveLength(0);
  });

  it('logs worker attention with the reason and since time while waiting', async () => {
    await writeTeam();
    const waiting = {
      ...snapshot({ pending: 1, blocked: 0, in_progress: 1, completed: 0, failed: 0 }, 'executing', [{
        name: 'worker-1', alive: false, liveness: 'dead', providerLiveness: 'dead',
        status: { state: 'working', updated_at: '' }, heartbeat: null, assignedTasks: ['1'], turnsWithoutProgress: 0,
      }]),
      tasks: {
        total: 2, pending: 1, blocked: 0, in_progress: 1, completed: 0, failed: 0,
        items: [{ id: '1', status: 'in_progress', owner: 'worker-1' }],
      },
    } as unknown as TeamSnapshotV2;
    vi.mocked(monitorTeamV2)
      .mockResolvedValueOnce(waiting)
      .mockResolvedValue(snapshot({ pending: 0, blocked: 0, in_progress: 0, completed: 2, failed: 0 }, 'completed'));
    vi.mocked(waitForSentinelReadiness).mockResolvedValue({ ready: true, blockers: [], skipped: false, timedOut: false, elapsedMs: 0, attempts: 1 });

    expect(await runMain()).toBe(0);
    expect(stderr).toContain(
      '[runtime-cli/v2] attention worker=worker-1 kind=dead tasks=1 since=unknown reason="the worker process has exited"',
    );
  });

  it('logs attention for an unowned pending task assigned to a dead worker while waiting', async () => {
    await writeTeam();
    const waiting = {
      ...snapshot({ pending: 1, blocked: 0, in_progress: 1, completed: 0, failed: 0 }, 'executing', [{
        name: 'worker-1', alive: false, liveness: 'dead', providerLiveness: 'dead',
        status: { state: 'working', updated_at: '' }, heartbeat: null, assignedTasks: ['1'], turnsWithoutProgress: 0,
      }]),
      tasks: {
        total: 2, pending: 1, blocked: 0, in_progress: 1, completed: 0, failed: 0,
        items: [{ id: '1', status: 'pending' }],
      },
    } as unknown as TeamSnapshotV2;
    vi.mocked(monitorTeamV2)
      .mockResolvedValueOnce(waiting)
      .mockResolvedValue(snapshot({ pending: 0, blocked: 0, in_progress: 0, completed: 2, failed: 0 }, 'completed'));
    vi.mocked(waitForSentinelReadiness).mockResolvedValue({ ready: true, blockers: [], skipped: false, timedOut: false, elapsedMs: 0, attempts: 1 });

    expect(await runMain()).toBe(0);
    expect(stderr).toContain(
      '[runtime-cli/v2] attention worker=worker-1 kind=dead tasks=1 since=unknown reason="the worker process has exited"',
    );
  });

  it('counts blocked tasks as outstanding instead of failing fast on a task-count mismatch', async () => {
    await writeTeam();
    const blocked = snapshot({ pending: 0, blocked: 1, in_progress: 1, completed: 0, failed: 0 }, 'executing');
    vi.mocked(monitorTeamV2)
      .mockResolvedValueOnce(blocked)
      .mockResolvedValueOnce(blocked)
      .mockResolvedValue(snapshot({ pending: 0, blocked: 0, in_progress: 0, completed: 2, failed: 0 }, 'completed'));
    vi.mocked(waitForSentinelReadiness).mockResolvedValue({ ready: true, blockers: [], skipped: false, timedOut: false, elapsedMs: 0, attempts: 1 });

    expect(await runMain()).toBe(0);
    expect(stderr).not.toContain('Persistent task-count mismatch');
  });

  it('keeps all-dead recovery grace when the only outstanding tasks are blocked', async () => {
    await writeTeam();
    const configPath = absPath(cwd, TeamPaths.config(TEAM));
    writeFileSync(configPath, JSON.stringify({
      ...JSON.parse(ownerConfig(1)),
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1' }],
    }));
    const deadWorkers = {
      ...snapshot({ pending: 0, blocked: 2, in_progress: 0, completed: 0, failed: 0 }, 'executing'),
      workers: [{
        name: 'worker-1', alive: false, liveness: 'dead', providerLiveness: 'dead',
        status: { state: 'unknown', updated_at: '' }, heartbeat: null, assignedTasks: ['1'], turnsWithoutProgress: 0,
      }],
    } as unknown as TeamSnapshotV2;
    vi.mocked(monitorTeamV2)
      .mockResolvedValueOnce(deadWorkers)
      .mockResolvedValue(snapshot({ pending: 0, blocked: 0, in_progress: 0, completed: 2, failed: 0 }, 'completed'));
    vi.mocked(waitForSentinelReadiness).mockResolvedValue({ ready: true, blockers: [], skipped: false, timedOut: false, elapsedMs: 0, attempts: 1 });

    expect(await runMain()).toBe(0);
    expect(JSON.parse(readFileSync(configPath, 'utf8')).all_dead_recovery).toBeDefined();
  });
});

describe('runtime-cli persistent owner bootstrap', () => {
  async function writeServiceOwner(): Promise<string> {
    await writeTeam();
    const path = absPath(cwd, TeamPaths.config(TEAM));
    writeFileSync(path, JSON.stringify({
      ...JSON.parse(ownerConfig(1)), active_recovery: undefined,
      worker_count: 1, workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1' }],
      leader_pane_id: '%0', tmux_window_owned: true,
      tmux_server_identity: { socket_path: '/tmp/test', server_pid: 7, process_started_at: 'linux:7' },
      service_descriptor: { schema_version: 1, service_generation: 1, service_attempt_id: '1:owner',
        auto_merge_enabled: true, workspace_root: cwd, leader_branch: 'feature', cadence_policy: 'worker-auto-commit-v1' },
    }));
    return path;
  }

  it('consumes forwarded shutdown in the resident runtime after taking ownership during recovery', async () => {
    const path = await writeServiceOwner();
    const owner = publishOwnerEpoch(cwd, TEAM, 1);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), runtime_owner_epoch: owner }));
    const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
    const wait = requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 0 });
    vi.mocked(monitorTeamV2).mockResolvedValue(snapshot({ pending: 0, blocked: 0, in_progress: 0, completed: 2, failed: 0 }, 'failed'));
    vi.mocked(shutdownTeamV2).mockClear().mockResolvedValue({ outcome: 'cleaned' });
    expect(await runMain()).toBe(1);
    expect(shutdownTeamV2).toHaveBeenCalledExactlyOnceWith(TEAM, cwd, expect.objectContaining({
      instanceId: INSTANCE_ID, force: true, timeoutMs: 0,
    }));
    await expect(wait()).resolves.toEqual({ outcome: 'cleaned' });
  });

  it('reports a single repair event per outage and reports again after service recovery', async () => {
    const path = await writeServiceOwner();
    const config = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({
      ...config, active_scale_up: {
        operation_id: 'adding-worker', phase: 'effects', pid: process.pid, process_started_at: 'linux:1',
        state_revision: 1, instance_id: INSTANCE_ID, created_at: config.created_at, updated_at: config.created_at,
      },
    }));
    const results = ['repair_required', 'synced', 'repair_required', 'repair_required', 'synced', 'repair_required'] as const;
    let index = 0;
    await runPersistentRecoveryOwnerLoop({ teamName: TEAM, cwd, instanceId: INSTANCE_ID }, {
      reconcileServices: async () => results[index++],
      monitor: async () => null,
      verifyFence: () => true,
      shouldContinue: iteration => iteration < results.length,
      sleep: async () => {
        if (index === 1) writeFileSync(path, JSON.stringify({ ...config, state_revision: 2 }));
      },
    });
    expect((await readTeamEvents(TEAM, cwd)).filter(event => event.reason === 'auto_merge_repair_required')).toHaveLength(2);
  });

  it.each(['detached-session', 'dedicated-window', 'split-pane'] as const)('drains a completed team after %s grace', async mode => {
    const path = await writeServiceOwner();
    vi.useFakeTimers({ toFake: ['Date'] });
    const observe = vi.spyOn(tmux, 'observeTeamSessionTargetPresence')
      .mockResolvedValueOnce({ kind: 'owned' })
      .mockResolvedValueOnce({ kind: 'unknown' })
      // The team window can disappear while the host session survives.
      .mockImplementation(async ({ sessionMode }) => ({ kind: sessionMode === mode ? 'absent' : 'present_unowned' } as const));
    const completed = snapshot({ pending: 0, blocked: 0, in_progress: 0, completed: 1, failed: 0 }, 'completed');
    const shutdown = vi.fn(async () => undefined);
    const states: string[] = [];
    const panes = ['alive', 'unknown', 'dead', 'dead', 'dead', 'dead'] as const;
    let index = 0;
    await runPersistentRecoveryOwnerLoop({ teamName: TEAM, cwd, instanceId: INSTANCE_ID }, {
      sessionMode: mode,
      reconcileServices: async () => 'synced',
      monitor: async () => ({ ...completed, workers: [{ liveness: panes[index++], providerLiveness: 'dead' }] } as TeamSnapshotV2),
      shutdown,
      verifyFence: () => true,
      shouldContinue: iteration => iteration < panes.length + 1,
      sleep: async () => {
        const config = JSON.parse(readFileSync(path, 'utf8'));
        states.push(config.all_dead_recovery ? 'grace' : config.lifecycle_state);
        vi.setSystemTime(Date.now() + 300_000);
      },
    });
    expect(states).toEqual(['active', 'active', 'active', 'active', 'grace', 'shutting_down']);
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({
      sessionName: `${TEAM}:0`, leaderPaneId: '%0', tmuxServerIdentity: expect.objectContaining({ server_pid: 7 }),
    }));
    expect(shutdown).toHaveBeenCalledExactlyOnceWith(TEAM, cwd, { force: true, instanceId: INSTANCE_ID, closedBy: 'runtime-exit' });
  });

  function successorInput() {
    return {
      teamName: TEAM, cwd, workerName: 'worker-1', requestId: 'bootstrap-intent', instanceId: INSTANCE_ID,
      bootstrap: {
        expectedEpoch: 2, predecessorEpoch: 1, predecessorNonce: 'dead-owner', predecessorPid: 99,
        predecessorProcessStartedAt: 'linux:99', pid: process.pid, processStartedAt: 'linux:1',
        nonce: 'successor', recoveryId: 'bootstrap-recovery',
      },
    };
  }

  it.each(['dedicated-window', 'split-pane'] as const)('starts completed-team grace for a %s successor only after recovery', async mode => {
    const path = await writeServiceOwner();
    const config = JSON.parse(readFileSync(path, 'utf8'));
    config.tmux_window_owned = mode === 'dedicated-window';
    writeFileSync(path, JSON.stringify({ ...config, active_recovery: JSON.parse(ownerConfig(1)).active_recovery }));
    const observe = vi.spyOn(tmux, 'observeTeamSessionTargetPresence').mockResolvedValue({ kind: 'absent' });
    const completed = snapshot({ pending: 0, blocked: 0, in_progress: 0, completed: 1, failed: 0 }, 'completed');

    await runPersistentRecoveryOwnerLoop(successorInput(), {
      expectedEpoch: 2, verifyFence: () => true, execute: vi.fn(),
      processIntents: vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
        writeFileSync(path, JSON.stringify({ ...config, state_revision: 2 }));
      }),
      reconcileServices: async () => 'synced',
      monitor: async () => ({ ...completed, workers: [{ liveness: 'dead', providerLiveness: 'dead' }] } as TeamSnapshotV2),
      shouldContinue: iteration => iteration < 2,
      sleep: async () => { expect(observe).not.toHaveBeenCalled(); },
    });

    expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionMode: mode }));
    expect(JSON.parse(readFileSync(path, 'utf8')).all_dead_recovery?.deadline_at).toBeDefined();
  });

  it('reconciles services from the config committed by the bootstrap effect', async () => {
    await reserveTeamInstance({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
    const configPath = absPath(cwd, TeamPaths.config(TEAM));
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, ownerConfig(1));
    const reconciled: unknown[] = [];
    const services = async (config: unknown): Promise<'synced'> => {
      reconciled.push(config);
      return 'synced';
    };

    await runPersistentRecoveryOwnerLoop(successorInput(), {
      expectedEpoch: 2,
      execute: async input => {
        writeFileSync(configPath, ownerConfig(2));
        return {
          outcome: 'failed', committed: false, error: 'team_mutation_busy', requestId: input.requestId,
          recoveryId: 'bootstrap-recovery', teamName: TEAM, workerName: input.workerName,
          updatedAt: new Date().toISOString(), message: 'Transient owner contention.',
        };
      },
      processIntents: async () => undefined,
      reconcileServices: services,
      monitor: async () => null,
      verifyFence: (_input, fence, expectedEpoch) => fence.epoch === expectedEpoch && fence.nonce === 'successor',
      shouldContinue: iteration => iteration < 1,
      sleep: async () => undefined,
    });

    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toMatchObject({ state_revision: 2 });
  });
});
