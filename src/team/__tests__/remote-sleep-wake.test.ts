import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { setRuntimeOwnerRecoveryClient, type RuntimeOwnerRecoveryClient } from '../runtime-v2.js';
import type { RemoteWorkerContext } from '../remote-launch.js';
import { remoteWorkerId } from '../remote-protocol.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { sleepTeam } from '../team-sleep.js';
import { wakeTeam } from '../team-wake.js';
import type { RecoverDeadWorkerV2Result, TeamConfig, WorkerInfo, WorkerParked } from '../types.js';

const state = vi.hoisted(() => ({
  /** Pane liveness keyed by pane id. */
  liveness: new Map<string, 'alive' | 'dead' | 'unknown'>(),
  /** Ordered record of the park, the retirement of a launch and the checks of the start. */
  events: [] as string[],
  /** The host does not confirm the park of a remote agent. */
  parkFails: false,
  /** Remote workers whose bridge is still running. The launch provider of a worker runs while its bridge runs. */
  bridgeRunning: new Set<string>(),
  /** The bridge of a parked remote worker ends on its own once the host has drained it. */
  bridgeEndsOnPark: true,
  /** The host reports the parked agent as missing: it stopped nothing. */
  parkMissing: false,
  /** Liveness of the pane of each remote worker at the moment it is parked. */
  paneAtPark: [] as string[],
  /** Agent types whose binary is not installed on this machine. */
  missingBinaries: [] as string[],
  tasks: [] as Array<{ id: string; owner?: string; status: string }>,
}));

// Stand-in for the remote launch module: the signatures of the remote launch contract, without contacting any host.
vi.mock('../remote-launch.js', () => ({
  parkRemoteWorker: vi.fn(async (worker: WorkerInfo, _context: RemoteWorkerContext): Promise<{ missing: boolean }> => {
    state.events.push(`park:${worker.name}`);
    state.paneAtPark.push(state.liveness.get(worker.pane_id ?? '') ?? 'unknown');
    if (state.parkFails) throw new Error('remote_host_unreachable');
    if (state.parkMissing) return { missing: true };
    // The pane is a shell and stays alive after the bridge ends: only the leader's kill stops it.
    if (state.bridgeEndsOnPark) state.bridgeRunning.delete(worker.name);
    return { missing: false };
  }),
  finalizeRemoteWorker: vi.fn(async (_worker: WorkerInfo, _context: RemoteWorkerContext) => ({
    outcome: 'missing' as const,
    warnings: [],
  })),
}));

vi.mock('../tmux-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tmux-session.js')>()),
  getOwnedWorkerLiveness: vi.fn(async (ownership: { paneId: string }) => state.liveness.get(ownership.paneId) ?? 'unknown'),
  killOwnedWorkerPane: vi.fn(async (ownership: { paneId: string }) => {
    state.events.push(`kill:${ownership.paneId}`);
    state.liveness.set(ownership.paneId, 'dead');
  }),
}));

vi.mock('../runtime-v2.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-v2.js')>()),
  // Ownership of a worker's pane comes from its config; the tmux identity check is not what these cases exercise.
  configuredPaneOwnership: (config: { tmux_session?: string }, worker: { pane_id?: string }) => worker.pane_id
    ? { provider: 'tmux', providerTarget: config.tmux_session, paneId: worker.pane_id, splitTarget: '', leaderPaneId: '', reservedPaneIds: [], source: 'adopted' }
    : null,
  paneTreeFence: () => ({ terminate: async () => [], read: async () => undefined }),
}));

vi.mock('../worker-launch-ack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker-launch-ack.js')>();
  return {
    ...actual,
    loadWorkerLaunchAttempt: vi.fn(async (input: { workerName: string }) =>
      ({ worker_name: input.workerName }) as unknown as Awaited<ReturnType<typeof actual.loadWorkerLaunchAttempt>>),
    retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async (attempt: { worker_name: string }, _reason: string, cleanup: () => Promise<boolean>) => {
      state.events.push(`retire:${attempt.worker_name}`);
      return cleanup();
    }),
    observeWorkerLaunchProvider: vi.fn(async (attempt: { worker_name: string }) =>
      state.bridgeRunning.has(attempt.worker_name) ? ('alive' as const) : ('dead' as const)),
  };
});

vi.mock('../worker-conversation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker-conversation.js')>()),
  resolveWorkerConversation: vi.fn(async () => null),
}));

vi.mock('../runtime-checkpoint.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-checkpoint.js')>()),
  ensureRuntimeCheckpoints: vi.fn(async () => []),
}));

vi.mock('../team-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-ops.js')>()),
  teamListTasks: vi.fn(async () => state.tasks),
}));

vi.mock('../cli-detection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cli-detection.js')>()),
  resolvePreflightBinaryPath: vi.fn((agentType: string) => {
    if (state.missingBinaries.includes(agentType)) throw new Error(`${agentType} binary is not installed`);
    return { path: `/usr/bin/${agentType}` };
  }),
}));

const teamName = 'remote-team';
const INSTANCE = '44444444-4444-4444-8444-444444444444';
const NOW = '2026-12-31T06:00:00.000Z';
const DEAD_OWNER = { pid: 999_999, process_started_at: 'linux:1' };
const REMOTE = { host: 'build', workspace: '/srv/app' };

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousSession: string | undefined;
let previousPreflight: string | undefined;

/** Recovery requests the fake client received, by worker name, in order. */
const recoveryCalls: string[] = [];
const fakeClient: RuntimeOwnerRecoveryClient = {
  requestRuntimeOwnerRecovery: async (input) => {
    recoveryCalls.push(input.workerName);
    return recovered(input);
  },
};

function recovered(input: { requestId: string; workerName: string; teamName: string }): RecoverDeadWorkerV2Result {
  return {
    outcome: 'recovered', committed: true, oldPaneId: '%old', newPaneId: '%new', requeuedTaskIds: [], continuationSequenceByTask: {},
    stateRevision: 2, activation: 'active', manifestSync: 'synced', servicesSync: 'synced', warnings: [],
    requestId: input.requestId, recoveryId: 'rec-1', teamName: input.teamName, workerName: input.workerName, updatedAt: NOW, conversation: 'resumed',
  };
}

const configPath = (): string => absPath(cwd, TeamPaths.config(teamName));

function localWorker(name: string, paneId: string | undefined, fields: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    name,
    index: Number(name.slice(-1)),
    role: 'executor',
    assigned_tasks: [],
    worker_cli: 'claude',
    launch_attempt_id: `attempt-${name}`,
    ...(paneId === undefined ? {} : { pane_id: paneId }),
    ...fields,
  };
}

function remoteWorker(name: string, paneId: string | undefined, fields: Partial<WorkerInfo> = {}): WorkerInfo {
  return localWorker(name, paneId, { remote: { ...REMOTE, worker_id: remoteWorkerId(teamName, name, INSTANCE) }, ...fields });
}

function parkedRecord(fields: Partial<WorkerParked> = {}): WorkerParked {
  return { pane_id: '%9', reason: 'sleep', interrupted: false, parked_at: NOW, conversation: null, ...fields };
}

function teamConfig(workers: WorkerInfo[], overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name: teamName,
    instance_id: INSTANCE,
    lifecycle_state: 'active',
    task: 'remote sleep and wake test',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: workers.length,
    max_workers: 20,
    workers,
    created_at: NOW,
    tmux_session: `${teamName}:0`,
    leader_session_id: 'session-1',
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
    ...overrides,
  };
}

function writeConfig(config: TeamConfig): void {
  mkdirSync(join(configPath(), '..'), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(config));
}

function readConfigFile(): TeamConfig {
  return JSON.parse(readFileSync(configPath(), 'utf8')) as TeamConfig;
}

function sleep(overrides: Partial<Parameters<typeof sleepTeam>[2]> = {}) {
  return sleepTeam(teamName, cwd, { instanceId: INSTANCE, reason: 'user', ...overrides });
}

beforeEach(() => {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'remote-sleep-wake-')));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousSession = process.env.CLAUDE_CODE_SESSION_ID;
  previousPreflight = process.env.OMC_TEAM_PREFLIGHT;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.OMC_TEAM_PREFLIGHT;
  vi.clearAllMocks();
  state.liveness.clear();
  state.liveness.set('%1', 'alive');
  state.liveness.set('%2', 'dead');
  state.events = [];
  state.parkFails = false;
  state.bridgeRunning.clear();
  state.bridgeEndsOnPark = true;
  state.parkMissing = false;
  state.paneAtPark = [];
  state.missingBinaries = [];
  state.tasks = [];
  recoveryCalls.length = 0;
  setRuntimeOwnerRecoveryClient(fakeClient);
});

afterEach(() => {
  setRuntimeOwnerRecoveryClient(undefined);
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
  else process.env.CLAUDE_CODE_SESSION_ID = previousSession;
  if (previousPreflight === undefined) delete process.env.OMC_TEAM_PREFLIGHT;
  else process.env.OMC_TEAM_PREFLIGHT = previousPreflight;
  rmSync(cwd, { recursive: true, force: true });
});

describe('sleeping a team with a remote worker', () => {
  it('parks the remote agent on its host, waits for its bridge to end, then stops its pane; a local worker stops as before', async () => {
    state.bridgeRunning.add('worker-1');
    writeConfig(teamConfig([remoteWorker('worker-1', '%1'), localWorker('worker-2', '%2')]));

    const result = await sleep({ remoteSyncEndTimeoutMs: 50 });

    expect(result.outcome).toBe('asleep');
    expect(result.workers.map((worker) => worker.stopped)).toEqual([true, true]);
    expect(state.events.filter((event) => event.startsWith('park:'))).toEqual(['park:worker-1']);
    // The pane is alive when the agent is parked; it is stopped only by the leader's kill after the bridge ended.
    expect(state.paneAtPark).toEqual(['alive']);
    expect(state.events.indexOf('park:worker-1')).toBeLessThan(state.events.indexOf('retire:worker-1'));
    expect(state.events.indexOf('retire:worker-1')).toBeLessThan(state.events.indexOf('kill:%1'));
    const saved = readConfigFile();
    const parked = saved.workers.find((worker) => worker.name === 'worker-1');
    expect(parked?.pane_id).toBeUndefined();
    expect(parked?.parked).toMatchObject({ pane_id: '%1', reason: 'sleep' });
    expect(saved.sleep?.phase).toBe('asleep');
  });

  it('keeps the pane of a remote worker whose host does not confirm the park; the sleep is partial', async () => {
    state.parkFails = true;
    state.bridgeRunning.add('worker-1');
    writeConfig(teamConfig([remoteWorker('worker-1', '%1'), localWorker('worker-2', '%2')]));

    const result = await sleep({ remoteSyncEndTimeoutMs: 50 });

    expect(result.outcome).toBe('partial');
    expect(result.workers.find((worker) => worker.name === 'worker-1')?.stopped).toBe(false);
    expect(state.events).not.toContain('retire:worker-1');
    expect(state.events).not.toContain('kill:%1');
    const saved = readConfigFile();
    const kept = saved.workers.find((worker) => worker.name === 'worker-1');
    expect(kept?.pane_id).toBe('%1');
    expect(kept?.parked).toBeUndefined();
    expect(saved.sleep?.phase).toBe('partial');
  });

  it('keeps the pane of a remote worker whose bridge does not end within the limit; the sleep is partial', async () => {
    state.bridgeEndsOnPark = false;
    state.bridgeRunning.add('worker-1');
    writeConfig(teamConfig([remoteWorker('worker-1', '%1')]));

    const result = await sleep({ remoteSyncEndTimeoutMs: 20 });

    expect(result.outcome).toBe('partial');
    expect(state.events.filter((event) => event.startsWith('park:'))).toEqual(['park:worker-1']);
    expect(state.events).not.toContain('retire:worker-1');
    expect(state.events).not.toContain('kill:%1');
    expect(state.liveness.get('%1')).toBe('alive');
    const kept = readConfigFile().workers.find((worker) => worker.name === 'worker-1');
    expect(kept?.pane_id).toBe('%1');
    expect(kept?.parked).toBeUndefined();
  });

  it('treats a remote worker the host reports missing as not stopped, even with its pane gone: the sleep is partial and its pane_id stays', async () => {
    state.parkMissing = true;
    // The pane is already gone (closed by hand), so only the host's answer decides.
    state.liveness.set('%1', 'dead');
    writeConfig(teamConfig([remoteWorker('worker-1', '%1')]));

    const result = await sleep({ remoteSyncEndTimeoutMs: 20 });

    expect(result.outcome).toBe('partial');
    expect(result.workers.find((worker) => worker.name === 'worker-1')?.stopped).toBe(false);
    expect(state.events).not.toContain('retire:worker-1');
    const saved = readConfigFile();
    const kept = saved.workers.find((worker) => worker.name === 'worker-1');
    expect(kept?.pane_id).toBe('%1');
    expect(kept?.parked).toBeUndefined();
    expect(saved.sleep?.phase).toBe('partial');
  });
});

describe('waking a team with a remote worker', () => {
  function sleepingConfig(workers: WorkerInfo[]): TeamConfig {
    return teamConfig(workers, { sleep: { phase: 'asleep', reason: 'user', owner: DEAD_OWNER, requested_at: NOW, updated_at: NOW } });
  }

  it('does not check the agent binary of a remote worker on this machine', async () => {
    process.env.OMC_TEAM_PREFLIGHT = '1';
    state.missingBinaries = ['codex'];
    writeConfig(sleepingConfig([remoteWorker('worker-2', undefined, { worker_cli: 'codex', parked: parkedRecord({ pane_id: '%2' }) })]));

    const result = await wakeTeam(teamName, cwd);

    expect(result).toMatchObject({ code: 0 });
    expect(recoveryCalls).toEqual(['worker-2']);
  });

  it('still refuses the wake when a local worker has no agent binary on this machine, and writes nothing', async () => {
    process.env.OMC_TEAM_PREFLIGHT = '1';
    state.missingBinaries = ['codex'];
    writeConfig(sleepingConfig([
      localWorker('worker-1', undefined, { worker_cli: 'codex', parked: parkedRecord({ pane_id: '%1' }) }),
      remoteWorker('worker-2', undefined, { worker_cli: 'codex', parked: parkedRecord({ pane_id: '%2' }) }),
    ]));
    const before = readFileSync(configPath(), 'utf8');

    const result = await wakeTeam(teamName, cwd);

    expect(result).toMatchObject({ code: 2, reason: 'preflight_failed' });
    expect(recoveryCalls).toEqual([]);
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });
});
