import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { tmuxExec } from '../../cli/tmux-utils.js';
import { hostBootNow } from '../host-boot.js';
import { resolveRuntimeCliPath } from '../runtime-owner-client.js';
import { setRuntimeOwnerRecoveryClient, type RuntimeOwnerRecoveryClient } from '../runtime-v2.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { parkTeamAfterRestart, relocateTeam } from '../team-relocate.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { takeoverTeam } from '../team-takeover.js';
import { readWakeReport, wakeTeam } from '../team-wake.js';
import type { RecoverDeadWorkerV2Result, TeamConfig, TmuxServerIdentity, WorkerInfo, WorkerParked } from '../types.js';

type RecoveryInput = Parameters<RuntimeOwnerRecoveryClient['requestRuntimeOwnerRecovery']>[0];

/** A real tmux server is needed by the one test that creates a window with the real session code. */
const REAL_TMUX = process.platform !== 'win32'
  && spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0
  && currentStrictProcessStartIdentity() !== null;

const mocks = vi.hoisted(() => {
  const state = {
    serverState: 'dead' as 'dead' | 'matching' | 'unknown',
    leaderAlive: false,
    /** Liveness of a helper's process by helper name; a helper not listed here is dead. */
    liveness: new Map<string, string>(),
    /** Launch pointer of a helper by name: an attempt, 'absent' or 'invalid'. */
    pending: new Map<string, unknown>(),
    /** Liveness of the process of a pending attempt, by attempt id; an attempt not listed here is dead. */
    startProof: new Map<string, string>(),
    /** Whether the launch record of an attempt ends, by attempt id; an attempt not listed here ends. */
    endResult: new Map<string, boolean>(),
    /** Attempts that were accepted, by attempt id; an attempt not listed here was never accepted. */
    accepted: new Set<string>(),
    tasks: [] as Array<{ id: string; subject: string; owner?: string; status: string; version?: number }>,
    /** A recovery request still waiting for its owner; the owner answers it when it is asked. */
    pendingRecovery: null as null | { workerName: string; requestId: string; resumeConversation: boolean },
    /** The helper whose checkpoint step throws before its recovery is asked. */
    failCheckpointsFor: undefined as string | undefined,
  };
  /** Ends the pointer that names this attempt, as ending the attempt removes its current pointer. */
  const endPending = (attemptId: string): void => {
    for (const [name, pending] of state.pending) {
      if (typeof pending === 'object' && pending !== null && (pending as { attempt_id?: string }).attempt_id === attemptId) {
        state.pending.delete(name);
      }
    }
  };
  return {
    state,
    endPending,
    observeTmuxServerIdentity: vi.fn(async () => state.serverState),
    captureTmuxServerIdentity: vi.fn(),
    createTeamSession: vi.fn(),
    killTeamSession: vi.fn(async () => true),
    workerPaneBelongsToOwnedProviderTarget: vi.fn(async () => state.leaderAlive),
    getWorkerProviderLiveness: vi.fn(async (_team: string, _cwd: string, _instance: string, worker: { name: string }) =>
      state.liveness.get(worker.name) ?? 'dead'),
    loadPendingWorkerLaunchAttempt: vi.fn(async (input: { workerName: string }) => state.pending.get(input.workerName) ?? 'absent'),
    loadWorkerLaunchAttempt: vi.fn(async (input: { attemptId: string; paneId: string }) => ({ attempt_id: input.attemptId, pane_id: input.paneId })),
    endWorkerLaunchOfEarlierBoot: vi.fn(async (attempt: { attempt_id: string }) => {
      const ended = state.endResult.get(attempt.attempt_id) ?? true;
      if (ended) endPending(attempt.attempt_id);
      return ended;
    }),
    retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async (attempt: { attempt_id: string }) => {
      endPending(attempt.attempt_id);
      return true;
    }),
    observeWorkerLaunchProvider: vi.fn(async (attempt: { attempt_id: string }) => state.startProof.get(attempt.attempt_id) ?? 'dead'),
    isWorkerLaunchAttemptAccepted: vi.fn(async (attempt: { attempt_id: string }) => state.accepted.has(attempt.attempt_id)),
  };
});

vi.mock('../tmux-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tmux-session.js')>()),
  observeTmuxServerIdentity: mocks.observeTmuxServerIdentity,
  captureTmuxServerIdentity: mocks.captureTmuxServerIdentity,
  createTeamSession: mocks.createTeamSession,
  killTeamSession: mocks.killTeamSession,
  workerPaneBelongsToOwnedProviderTarget: mocks.workerPaneBelongsToOwnedProviderTarget,
}));

vi.mock('../worker-provider-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker-provider-liveness.js')>()),
  getWorkerProviderLiveness: mocks.getWorkerProviderLiveness,
}));

vi.mock('../worker-launch-ack.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker-launch-ack.js')>()),
  loadPendingWorkerLaunchAttempt: mocks.loadPendingWorkerLaunchAttempt,
  loadWorkerLaunchAttempt: mocks.loadWorkerLaunchAttempt,
  endWorkerLaunchOfEarlierBoot: mocks.endWorkerLaunchOfEarlierBoot,
  retireAndCleanupCurrentWorkerLaunchAttempt: mocks.retireAndCleanupCurrentWorkerLaunchAttempt,
  observeWorkerLaunchProvider: mocks.observeWorkerLaunchProvider,
  isWorkerLaunchAttemptAccepted: mocks.isWorkerLaunchAttemptAccepted,
}));

vi.mock('../worker-conversation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker-conversation.js')>()),
  resolveWorkerConversation: vi.fn(async () => null),
}));

vi.mock('../team-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-ops.js')>()),
  teamListTasks: vi.fn(async () => mocks.state.tasks),
  teamListMailbox: vi.fn(async () => []),
}));

vi.mock('../team-leader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-leader.js')>()),
  observeTeamLeader: vi.fn(() => 'dead'),
  currentLeaderProcess: vi.fn(() => undefined),
}));

vi.mock('../team-owner-epoch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-owner-epoch.js')>()),
  isProcessIdentityDead: (owner: { pid: number }) => owner.pid === 999_999,
  currentProcessStartIdentity: () => (process.platform === 'darwin' ? 'darwin:4242:1'
    : process.platform === 'win32' ? 'win32:4242' : 'linux:4242'),
}));

vi.mock('../runtime-owner-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-owner-client.js')>()),
  resolveRuntimeCliPath: vi.fn(() => '/usr/bin/omc-runtime'),
  findPendingRecovery: vi.fn((_cwd: string, _teamName: string, workerName: string) => {
    const pending = mocks.state.pendingRecovery;
    return pending && pending.workerName === workerName
      ? { requestId: pending.requestId, resumeConversation: pending.resumeConversation }
      : null;
  }),
}));

vi.mock('../runtime-checkpoint.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-checkpoint.js')>()),
  ensureRuntimeCheckpoints: vi.fn(async (_teamName: string, workerName: string) => {
    if (mocks.state.failCheckpointsFor === workerName) throw new Error('checkpoint_unreadable');
    return [];
  }),
}));

const TEAM = 'restart-team';
const INSTANCE = '55555555-5555-4555-8555-555555555555';
const NOW = '2026-12-31T06:00:00.000Z';
const DEAD_OWNER = { pid: 999_999, process_started_at: 'linux:1' };
const OLD_SERVER: TmuxServerIdentity = { socket_path: '/tmp/tmux-old/default', server_pid: 4000, process_started_at: 'linux:boot-old:4000' };
const NEW_SERVER: TmuxServerIdentity = { socket_path: '/tmp/tmux-new/default', server_pid: 5000, process_started_at: 'linux:boot-new:5000' };
const SESSION = {
  sessionName: `${TEAM}:0`,
  leaderPaneId: '%9',
  workerPaneIds: [] as string[],
  sessionMode: 'detached-session' as const,
  tmuxServerIdentity: NEW_SERVER,
};

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousSession: string | undefined;
let previousPreflight: string | undefined;
let previousOmcHome: string | undefined;

/** Recovery requests the owner received, in order. */
const calls: Array<{ workerName: string; requestId: string; resumeConversation?: boolean }> = [];

const client: RuntimeOwnerRecoveryClient = {
  requestRuntimeOwnerRecovery: async (input) => {
    calls.push({ workerName: input.workerName, requestId: input.requestId, resumeConversation: input.resumeConversation });
    return markBack(input);
  },
};

const configPath = (): string => absPath(cwd, TeamPaths.config(TEAM));
const readText = (): string => readFileSync(configPath(), 'utf8');
const readConfig = (): TeamConfig => JSON.parse(readText()) as TeamConfig;

function writeConfig(config: TeamConfig): void {
  mkdirSync(join(configPath(), '..'), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(config));
}

function backResult(input: RecoveryInput): RecoverDeadWorkerV2Result {
  return {
    outcome: 'recovered', committed: true, oldPaneId: '%old', newPaneId: '%new', requeuedTaskIds: [], continuationSequenceByTask: {},
    stateRevision: 2, activation: 'active', manifestSync: 'synced', servicesSync: 'synced', warnings: [],
    requestId: input.requestId, recoveryId: 'rec-1', teamName: input.teamName, workerName: input.workerName, updatedAt: NOW, conversation: 'resumed',
  };
}

/** Stands in for the owner's recovery: the helper runs again in a new pane, and its parked record and recovery are gone. */
function markBack(input: RecoveryInput): RecoverDeadWorkerV2Result {
  const config = readConfig();
  config.workers = config.workers.map((worker): WorkerInfo => {
    if (worker.name !== input.workerName) return worker;
    const back: WorkerInfo = { ...worker, pane_id: `%back-${worker.name}` };
    delete back.parked;
    return back;
  });
  if (config.active_recovery?.worker_name === input.workerName) delete config.active_recovery;
  writeConfig(config);
  if (mocks.state.pendingRecovery?.requestId === input.requestId) mocks.state.pendingRecovery = null;
  return backResult(input);
}

/** The host record of an earlier boot of this same machine. */
function earlierBoot(): TeamConfig['host_boot'] {
  const now = hostBootNow();
  return { ...now, boot_id: '00000000-0000-4000-8000-00000000beef', boot_time: now.boot_time - 86_400 };
}

function worker(name: string, index: number, fields: Partial<WorkerInfo> = {}): WorkerInfo {
  return { name, index, role: 'executor', assigned_tasks: [], worker_cli: 'claude', launch_attempt_id: `attempt-${name}`, ...fields };
}

/** A helper whose pane is still in the team window, as before a restart. */
function running(index: number): WorkerInfo {
  return worker(`worker-${index}`, index, { pane_id: `%${index}` });
}

/** A helper that is parked in a pane of the team, with no pane of its own. */
function parkedWorker(index: number, pane: string): WorkerInfo {
  const parked: WorkerParked = { pane_id: pane, reason: 'sleep', interrupted: false, parked_at: NOW, conversation: null };
  return worker(`worker-${index}`, index, { parked });
}

function baseConfig(workers: WorkerInfo[], overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name: TEAM,
    instance_id: INSTANCE,
    lifecycle_state: 'active',
    task: 'restart test',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: workers.length,
    max_workers: 20,
    workers,
    created_at: NOW,
    tmux_session: `${TEAM}:0`,
    tmux_window_owned: false,
    tmux_server_identity: OLD_SERVER,
    leader_session_id: 'session-1',
    leader_cwd: cwd,
    next_task_id: 1,
    leader_pane_id: '%0',
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
    host_boot: earlierBoot(),
    ...overrides,
  };
}

beforeEach(() => {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-wake-restart-')));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousSession = process.env.CLAUDE_CODE_SESSION_ID;
  previousPreflight = process.env.OMC_TEAM_PREFLIGHT;
  previousOmcHome = process.env.OMC_HOME;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  process.env.OMC_HOME = join(cwd, 'omc-home');
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.OMC_TEAM_PREFLIGHT;
  vi.clearAllMocks();
  mocks.state.serverState = 'dead';
  mocks.state.leaderAlive = false;
  mocks.state.liveness.clear();
  mocks.state.pending.clear();
  mocks.state.startProof.clear();
  mocks.state.endResult.clear();
  mocks.state.accepted.clear();
  mocks.state.tasks = [];
  mocks.state.pendingRecovery = null;
  mocks.state.failCheckpointsFor = undefined;
  mocks.createTeamSession.mockReset();
  mocks.createTeamSession.mockResolvedValue(SESSION);
  mocks.captureTmuxServerIdentity.mockReset();
  mocks.captureTmuxServerIdentity.mockResolvedValue(NEW_SERVER);
  calls.length = 0;
  setRuntimeOwnerRecoveryClient(client);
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
  if (previousOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = previousOmcHome;
  rmSync(cwd, { recursive: true, force: true });
});

describe('wakeTeam after a restart', () => {
  it('brings every helper of a team of an earlier boot back in a new window, under the same names', async () => {
    writeConfig(baseConfig([running(1), running(2), running(3)]));

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(mocks.createTeamSession).toHaveBeenCalledTimes(1);
    expect(calls.map((call) => call.workerName)).toEqual(['worker-1', 'worker-2', 'worker-3']);
    const stored = readConfig();
    expect(stored.workers.map((entry) => entry.name)).toEqual(['worker-1', 'worker-2', 'worker-3']);
    expect(stored.tmux_server_identity).toEqual(NEW_SERVER);
    expect(stored.host_boot).toEqual({ ...hostBootNow(), boot_time: expect.any(Number) });
    expect(stored.sleep).toBeUndefined();
    expect(readWakeReport(cwd, TEAM)?.attach).toContain(`Attach with: tmux -S '${NEW_SERVER.socket_path}' attach -t '${TEAM}:0'`);
  });

  it('re-projects a manifest that an interrupted host rebind left on the new server before it reads the team', async () => {
    writeConfig(baseConfig([running(1), running(2)]));
    const manifestPath = absPath(cwd, TeamPaths.manifest(TEAM));
    mkdirSync(join(manifestPath, '..'), { recursive: true });
    writeFileSync(manifestPath, JSON.stringify({
      schema_version: 2,
      name: TEAM,
      instance_id: INSTANCE,
      tmux_server_identity: NEW_SERVER,
      tmux_session: `${TEAM}:0`,
      leader_pane_id: '%9',
      workers: [],
    }));

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(calls.map((call) => call.workerName)).toEqual(['worker-1', 'worker-2']);
    expect(readConfig().tmux_server_identity).toEqual(NEW_SERVER);
  });

  it('does not signal a helper whose process has this process id when its start identity differs', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    mocks.state.liveness.set('worker-1', 'dead');
    writeConfig(baseConfig([running(1), running(2)]));
    try {
      const result = await wakeTeam(TEAM, cwd);

      expect(result.code).toBe(0);
      expect(kill.mock.calls.some(([pid]) => pid === process.pid)).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });

  it('answers an interrupted helper recovery with its own request ID, and the team comes back', async () => {
    mocks.state.pendingRecovery = { workerName: 'worker-1', requestId: 'interrupted-request', resumeConversation: true };
    writeConfig(baseConfig(
      [{ ...running(1), pane_id: '%5' }, running(2)],
      {
        runtime_owner_epoch: { epoch: 1, nonce: 'n', pid: 999_999, process_started_at: 'linux:1', created_at: NOW },
        active_recovery: {
          request_id: 'interrupted-request', recovery_id: 'rec-1', worker_name: 'worker-1', original_pane_id: '%1',
          owner_epoch: 1, owner_nonce: 'n', phase: 'active', state_revision: 1, created_at: NOW, updated_at: NOW,
        },
      },
    ));

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(calls[0]).toMatchObject({ workerName: 'worker-1', requestId: 'interrupted-request' });
    expect(calls.map((call) => call.workerName)).toEqual(['worker-1', 'worker-2']);
    expect(readConfig().active_recovery).toBeUndefined();
  });

  it('keeps the task of an interrupted recovery with the same helper in the wake report', async () => {
    mocks.state.pendingRecovery = { workerName: 'worker-1', requestId: 'interrupted-request', resumeConversation: true };
    mocks.state.tasks = [{ id: '7', subject: 'Fix the retry', owner: 'worker-1', status: 'in_progress' }];
    writeConfig(baseConfig(
      [{ ...running(1), pane_id: '%5' }],
      {
        runtime_owner_epoch: { epoch: 1, nonce: 'n', pid: 999_999, process_started_at: 'linux:1', created_at: NOW },
        active_recovery: {
          request_id: 'interrupted-request', recovery_id: 'rec-1', worker_name: 'worker-1', original_pane_id: '%1',
          owner_epoch: 1, owner_nonce: 'n', phase: 'active', state_revision: 1, created_at: NOW, updated_at: NOW,
        },
      },
    ));

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(result.report?.workers[0]).toMatchObject({ name: 'worker-1', outcome: 'resumed', task_id: '7' });
  });

  it('ends a start that was left without a decision, and the helpers come back', async () => {
    mocks.state.pending.set('worker-1', { attempt_id: 'pending-attempt', pane_id: '%1' });
    writeConfig(baseConfig([running(1), running(2)]));

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(mocks.endWorkerLaunchOfEarlierBoot).toHaveBeenCalledWith(expect.objectContaining({ attempt_id: 'pending-attempt' }));
    expect(calls.map((call) => call.workerName)).toEqual(['worker-1', 'worker-2']);
  });

  it('keeps a helper whose launch pointer cannot be read parked with cleanup pending, and brings the others back', async () => {
    mocks.state.pending.set('worker-2', 'invalid');
    writeConfig(baseConfig([running(1), running(2)]));

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(4);
    expect(result.report?.workers.find((entry) => entry.name === 'worker-2')).toMatchObject({
      outcome: 'not_returned',
      reason: 'worker_cleanup_incomplete',
    });
    expect(readConfig().workers.find((entry) => entry.name === 'worker-2')?.parked?.cleanup_pending).toBe(true);
    expect(mocks.endWorkerLaunchOfEarlierBoot).not.toHaveBeenCalledWith(expect.objectContaining({ attempt_id: 'attempt-worker-2' }));
    expect(mocks.createTeamSession).toHaveBeenCalledTimes(1);
    expect(calls.map((call) => call.workerName)).toEqual(['worker-1']);
  });

  it('refuses a team of the same boot whose helper is not proven dead, names the helper, and writes nothing', async () => {
    mocks.state.liveness.set('worker-1', 'unknown');
    writeConfig(baseConfig([running(1), running(2)], { host_boot: hostBootNow() }));
    const before = readText();

    const result = await wakeTeam(TEAM, cwd);

    expect(result).toMatchObject({ code: 2, reason: 'worker_process_not_proven_dead' });
    expect(result.message).toContain('worker-1');
    expect(readText()).toBe(before);
    expect(mocks.retireAndCleanupCurrentWorkerLaunchAttempt).not.toHaveBeenCalled();
    expect(mocks.createTeamSession).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('refuses a team of an earlier boot while one of its helpers is alive, and writes nothing', async () => {
    mocks.state.liveness.set('worker-2', 'alive');
    writeConfig(baseConfig([running(1), running(2)]));
    const before = readText();

    const result = await wakeTeam(TEAM, cwd);

    expect(result).toMatchObject({ code: 2, reason: 'worker_process_alive' });
    expect(readText()).toBe(before);
    expect(mocks.createTeamSession).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('finishes a restart that stopped after the helpers were parked', async () => {
    writeConfig(baseConfig([running(1), running(2)]));
    expect(await parkTeamAfterRestart(TEAM, cwd, INSTANCE, 'waking')).toMatchObject({ ok: true });
    // The process that wrote the waking phase has ended.
    writeConfig({ ...readConfig(), sleep: { phase: 'waking', reason: 'restart', owner: DEAD_OWNER, requested_at: NOW, updated_at: NOW } });

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(mocks.createTeamSession).toHaveBeenCalledTimes(1);
    expect(readConfig().sleep).toBeUndefined();
  });

  it('finishes a restart that stopped after the window was recorded', async () => {
    writeConfig(baseConfig([running(1), running(2)]));
    expect(await relocateTeam({ teamName: TEAM, cwd, instanceId: INSTANCE, cause: 'earlier_boot' })).toMatchObject({ ok: true });
    writeConfig({ ...readConfig(), sleep: { phase: 'waking', reason: 'restart', owner: DEAD_OWNER, requested_at: NOW, updated_at: NOW } });
    mocks.state.serverState = 'matching';
    mocks.state.leaderAlive = true;

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(mocks.createTeamSession).toHaveBeenCalledTimes(1);
    expect(readConfig().sleep).toBeUndefined();
    expect(calls.map((call) => call.workerName)).toEqual(['worker-1', 'worker-2']);
  });

  it('brings the team back after each of two restarts in a row', async () => {
    writeConfig(baseConfig([running(1), running(2)]));
    expect((await wakeTeam(TEAM, cwd)).code).toBe(0);

    // The machine restarts again: the team records an earlier boot while its helpers run in their panes.
    writeConfig({ ...readConfig(), host_boot: earlierBoot() });
    expect((await wakeTeam(TEAM, cwd)).code).toBe(0);

    expect(mocks.createTeamSession).toHaveBeenCalledTimes(2);
    expect(readConfig().sleep).toBeUndefined();
  });

  it('keeps a helper whose cleanup failed parked, and brings it back once its record is repaired, in the same window', async () => {
    mocks.state.endResult.set('attempt-worker-2', false);
    writeConfig(baseConfig([running(1), running(2), running(3)]));

    const first = await wakeTeam(TEAM, cwd);

    expect(first.code).toBe(4);
    expect(first.report?.workers.find((entry) => entry.name === 'worker-2')).toMatchObject({
      outcome: 'not_returned',
      reason: 'worker_cleanup_incomplete',
    });
    expect(readConfig().workers.find((entry) => entry.name === 'worker-2')?.parked?.cleanup_pending).toBe(true);
    expect(mocks.createTeamSession).toHaveBeenCalledTimes(1);

    // The record is repaired; the window of the first wake is still the team's.
    mocks.state.endResult.set('attempt-worker-2', true);
    mocks.state.serverState = 'matching';
    mocks.state.leaderAlive = true;
    mocks.state.liveness.set('worker-1', 'alive');
    mocks.state.liveness.set('worker-3', 'alive');

    const second = await wakeTeam(TEAM, cwd);

    expect(second.code).toBe(0);
    expect(second.report?.attach).toContain(`Attach with: tmux -S '${NEW_SERVER.socket_path}' attach -t '${TEAM}:0'`);
    expect(readConfig().workers.find((entry) => entry.name === 'worker-2')?.parked).toBeUndefined();
    expect(mocks.createTeamSession).toHaveBeenCalledTimes(1);
  });

  it('moves an asleep team with a live server and no leader pane into a new window after a takeover without a pane', async () => {
    mocks.state.serverState = 'matching';
    mocks.state.leaderAlive = false;
    writeConfig(baseConfig([parkedWorker(1, '%2'), parkedWorker(2, '%3')], {
      host_boot: hostBootNow(),
      sleep: { phase: 'asleep', reason: 'user', owner: DEAD_OWNER, requested_at: NOW, updated_at: NOW },
    }));

    const taken = await takeoverTeam(TEAM, cwd, { sessionId: 'session-new', paneId: null });
    expect(taken).toMatchObject({ outcome: 'taken_over', moved_panes: [] });

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(mocks.createTeamSession).toHaveBeenCalledTimes(1);
    expect(calls.map((call) => call.workerName)).toEqual(['worker-1', 'worker-2']);
  });

  it('brings the helpers back after a takeover without a pane on a team of an earlier boot', async () => {
    writeConfig(baseConfig([running(1), running(2)]));

    const taken = await takeoverTeam(TEAM, cwd, { sessionId: 'session-new', paneId: null });
    expect(taken).toMatchObject({ outcome: 'taken_over', next_step: 'wake', moved_panes: [] });

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(calls.map((call) => call.workerName)).toEqual(['worker-1', 'worker-2']);
  });

  it.skipIf(!REAL_TMUX)('brings the team back into a real tmux session, and a TMUX_PANE of another session does not become its leader', async () => {
    const tmuxDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'tmux-')));
    const saved = {
      TMUX: process.env.TMUX,
      TMUX_PANE: process.env.TMUX_PANE,
      TMUX_TMPDIR: process.env.TMUX_TMPDIR,
      CMUX_SURFACE_ID: process.env.CMUX_SURFACE_ID,
    };
    const actualTmux = await vi.importActual<typeof import('../tmux-session.js')>('../tmux-session.js');
    process.env.TMUX_TMPDIR = tmuxDir;
    process.env.TMUX_PANE = '%777';
    delete process.env.TMUX;
    delete process.env.CMUX_SURFACE_ID;
    mocks.createTeamSession.mockImplementationOnce(actualTmux.createTeamSession);
    // The tmux server guard runs this file, so it must exist. The stub exits 0 and stands in for the built runtime.
    const runtimeStub = join(tmuxDir, 'runtime-cli.cjs');
    writeFileSync(runtimeStub, '');
    vi.mocked(resolveRuntimeCliPath).mockReturnValue(runtimeStub);
    writeConfig(baseConfig([running(1), running(2)]));
    let socket: string | null = null;
    try {
      const result = await wakeTeam(TEAM, cwd);
      expect(result.code).toBe(0);
      const stored = readConfig();
      const identity = stored.tmux_server_identity;
      if (!identity) throw new Error('the woken team has no tmux server identity');
      socket = identity.socket_path;
      tmuxExec(['-S', identity.socket_path, 'has-session', '-t', stored.tmux_session], { stripTmux: true, stdio: 'pipe' });
      expect(stored.leader_pane_id).not.toBe('%777');
    } finally {
      vi.mocked(resolveRuntimeCliPath).mockReturnValue('/usr/bin/omc-runtime');
      if (socket !== null) {
        try {
          tmuxExec(['-S', socket, 'kill-server'], { stripTmux: true, stdio: 'ignore' });
        } catch {
          // The server is already gone.
        }
      }
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(tmuxDir, { recursive: true, force: true });
    }
  });

  it('puts the sleep back as it was when the owner fails after the team was moved', async () => {
    writeConfig(baseConfig([running(1), running(2)]));
    mocks.state.failCheckpointsFor = 'worker-1';

    const result = await wakeTeam(TEAM, cwd);

    expect(result).toMatchObject({ code: 2, reason: 'wake_failed' });
    expect(readConfig().sleep).toMatchObject({ phase: 'asleep' });
    expect(readConfig().workers.every((entry) => entry.parked?.reason === 'restart')).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('puts the sleep back as it was when the window cannot be created after the helpers were parked', async () => {
    writeConfig(baseConfig([running(1), running(2)]));
    mocks.createTeamSession.mockRejectedValueOnce(new Error('no tmux server'));

    const result = await wakeTeam(TEAM, cwd);

    expect(result).toMatchObject({ code: 2, reason: 'team_session_failed' });
    expect(readConfig().sleep).toMatchObject({ phase: 'asleep' });
    expect(readConfig().workers.every((entry) => entry.parked?.reason === 'restart' && entry.pane_id === undefined)).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe('a parked helper whose new start was pending when the team was restarted', () => {
  /** The launch pointer of a helper names an attempt that has no pane and no launch recorded in the config yet. */
  function pendingStart(name: string, attemptId: string): void {
    mocks.state.pending.set(name, { attempt_id: attemptId, worker_name: name });
  }

  it('ends that pending start on an earlier boot, and the helpers come back', async () => {
    pendingStart('worker-2', 'pending-worker-2');
    writeConfig(baseConfig([running(1), parkedWorker(2, '%2')]));

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(mocks.endWorkerLaunchOfEarlierBoot).toHaveBeenCalledWith(expect.objectContaining({ attempt_id: 'pending-worker-2' }));
    expect(mocks.state.pending.has('worker-2')).toBe(false);
    expect(calls.map((call) => call.workerName)).toEqual(['worker-1', 'worker-2']);
  });

  it('lets the owner bring back a helper whose interrupted recovery is still active, once its pending start is ended', async () => {
    pendingStart('worker-2', 'pending-worker-2');
    mocks.state.pendingRecovery = { workerName: 'worker-2', requestId: 'interrupted-request', resumeConversation: true };
    // Stands in for the owner: it reads the liveness of the helper through its launch pointer, and a pointer that names another start
    // leaves that liveness unknown, so the recovery is refused.
    setRuntimeOwnerRecoveryClient({
      requestRuntimeOwnerRecovery: async (input) => {
        calls.push({ workerName: input.workerName, requestId: input.requestId, resumeConversation: input.resumeConversation });
        if (mocks.state.pending.has(input.workerName)) {
          return {
            outcome: 'failed', committed: false, requestId: input.requestId, recoveryId: 'rec-1', teamName: input.teamName,
            workerName: input.workerName, updatedAt: NOW, error: 'worker_liveness_unknown',
          };
        }
        return markBack(input);
      },
    });
    writeConfig(baseConfig([running(1), parkedWorker(2, '%2')], {
      runtime_owner_epoch: { epoch: 1, nonce: 'n', pid: 999_999, process_started_at: 'linux:1', created_at: NOW },
      active_recovery: {
        request_id: 'interrupted-request', recovery_id: 'rec-1', worker_name: 'worker-2', original_pane_id: '%2',
        owner_epoch: 1, owner_nonce: 'n', phase: 'active', state_revision: 1, created_at: NOW, updated_at: NOW,
      },
    }));

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(mocks.state.pending.has('worker-2')).toBe(false);
    expect(calls[0]).toMatchObject({ workerName: 'worker-2', requestId: 'interrupted-request' });
    expect(calls.map((call) => call.workerName)).toEqual(['worker-2', 'worker-1']);
    expect(readConfig().active_recovery).toBeUndefined();
  });

  it('ends that pending start on the same boot once its process is proven dead, and the helpers come back', async () => {
    pendingStart('worker-2', 'pending-worker-2');
    mocks.state.startProof.set('pending-worker-2', 'dead');
    writeConfig(baseConfig([running(1), parkedWorker(2, '%2')], { host_boot: hostBootNow() }));

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(mocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ attempt_id: 'pending-worker-2' }), 'restart', expect.any(Function),
    );
    expect(mocks.state.pending.has('worker-2')).toBe(false);
    expect(calls.map((call) => call.workerName)).toEqual(['worker-1', 'worker-2']);
  });

  it('ends a start that was never accepted on the same boot, and the helpers come back', async () => {
    pendingStart('worker-2', 'pending-worker-2');
    mocks.state.startProof.set('pending-worker-2', 'unknown');
    writeConfig(baseConfig([running(1), parkedWorker(2, '%2')], { host_boot: hostBootNow() }));

    const result = await wakeTeam(TEAM, cwd);

    expect(result.code).toBe(0);
    expect(mocks.endWorkerLaunchOfEarlierBoot).toHaveBeenCalledWith(expect.objectContaining({ attempt_id: 'pending-worker-2' }));
    expect(mocks.retireAndCleanupCurrentWorkerLaunchAttempt).not.toHaveBeenCalledWith(
      expect.objectContaining({ attempt_id: 'pending-worker-2' }), 'restart', expect.any(Function),
    );
    expect(mocks.state.pending.has('worker-2')).toBe(false);
    expect(calls.map((call) => call.workerName)).toEqual(['worker-1', 'worker-2']);
  });

  it('refuses a team of the same boot whose accepted start is not proven dead, names the helper, and writes nothing', async () => {
    pendingStart('worker-2', 'pending-worker-2');
    mocks.state.accepted.add('pending-worker-2');
    mocks.state.startProof.set('pending-worker-2', 'unknown');
    writeConfig(baseConfig([running(1), parkedWorker(2, '%2')], { host_boot: hostBootNow() }));
    const before = readText();

    const result = await wakeTeam(TEAM, cwd);

    expect(result).toMatchObject({ code: 2, reason: 'worker_process_not_proven_dead' });
    expect(result.message).toContain('worker-2');
    expect(readText()).toBe(before);
    expect(mocks.state.pending.has('worker-2')).toBe(true);
    expect(mocks.retireAndCleanupCurrentWorkerLaunchAttempt).not.toHaveBeenCalled();
    expect(mocks.createTeamSession).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });
});
