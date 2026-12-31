import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hostBootNow } from '../host-boot.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { parkTeamAfterRestart, relocateTeam, relocationCause } from '../team-relocate.js';
import type { TeamConfig, TmuxServerIdentity, WorkerInfo, WorkerParked } from '../types.js';

const mocks = vi.hoisted(() => {
  const state = {
    serverState: 'dead' as 'dead' | 'matching' | 'unknown',
    leaderAlive: false,
    liveness: new Map<string, string>(),
    pending: new Map<string, unknown>(),
    endResult: new Map<string, boolean>(),
    retire: true,
  };
  return {
    state,
    observeTmuxServerIdentity: vi.fn(async () => state.serverState),
    captureTmuxServerIdentity: vi.fn(),
    createTeamSession: vi.fn(),
    killTeamSession: vi.fn(async () => true),
    workerPaneBelongsToOwnedProviderTarget: vi.fn(async () => state.leaderAlive),
    getWorkerProviderLiveness: vi.fn(async (_team: string, _cwd: string, _instance: string, worker: { name: string }) =>
      state.liveness.get(worker.name) ?? 'unknown'),
    loadPendingWorkerLaunchAttempt: vi.fn(async (input: { workerName: string }) =>
      state.pending.get(input.workerName) ?? 'absent'),
    loadWorkerLaunchAttempt: vi.fn(async (input: { attemptId: string; paneId: string }) =>
      ({ attempt_id: input.attemptId, pane_id: input.paneId })),
    endWorkerLaunchOfEarlierBoot: vi.fn(async (attempt: { attempt_id: string }) => state.endResult.get(attempt.attempt_id) ?? true),
    retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async () => state.retire),
    isProcessIdentityDead: vi.fn((owner: { pid: number }) => owner.pid === 999_999),
    currentProcessStartIdentity: vi.fn(() => 'linux:boot-self:1'),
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
}));

vi.mock('../worker-conversation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker-conversation.js')>()),
  resolveWorkerConversation: vi.fn(async () => null),
}));

vi.mock('../team-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-ops.js')>()),
  teamListTasks: vi.fn(async () => []),
}));

vi.mock('../runtime-owner-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-owner-client.js')>()),
  resolveRuntimeCliPath: vi.fn(() => '/usr/bin/omc-runtime'),
}));

vi.mock('../team-owner-epoch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-owner-epoch.js')>()),
  isProcessIdentityDead: mocks.isProcessIdentityDead,
  currentProcessStartIdentity: mocks.currentProcessStartIdentity,
}));

const TEAM = 'relocate-team';
const INSTANCE = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-12-31T06:00:00.000Z';
const OLD_SERVER: TmuxServerIdentity = { socket_path: '/tmp/tmux-old/default', server_pid: 4000, process_started_at: 'linux:boot-old:4000' };
const NEW_SERVER: TmuxServerIdentity = { socket_path: '/tmp/tmux-new/default', server_pid: 5000, process_started_at: 'linux:boot-new:5000' };
const STALE_SERVER: TmuxServerIdentity = { socket_path: '/tmp/tmux-stale/default', server_pid: 3000, process_started_at: 'linux:boot-stale:3000' };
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

const configPath = (): string => absPath(cwd, TeamPaths.config(TEAM));
const readConfigText = (): string => readFileSync(configPath(), 'utf8');
const readConfig = (): TeamConfig => JSON.parse(readConfigText()) as TeamConfig;

/** The host record of the current boot, as the team would have written it. */
function sameBoot(): TeamConfig['host_boot'] {
  return hostBootNow();
}

/** A host record of an earlier boot of this same machine. */
function earlierBoot(): TeamConfig['host_boot'] {
  const now = hostBootNow();
  return { ...now, boot_id: '00000000-0000-4000-8000-00000000beef', boot_time: now.boot_time - 86_400 };
}

function worker(name: string, index: number, fields: Partial<WorkerInfo> = {}): WorkerInfo {
  return { name, index, role: 'executor', assigned_tasks: [], worker_cli: 'claude', ...fields };
}

function running(index: number): WorkerInfo {
  return worker(`worker-${index}`, index, { pane_id: `%${index}`, launch_attempt_id: `attempt-worker-${index}` });
}

function baseConfig(workers: WorkerInfo[], overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name: TEAM,
    instance_id: INSTANCE,
    lifecycle_state: 'active',
    task: 'relocate test',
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

function writeConfig(config: TeamConfig): void {
  mkdirSync(join(configPath(), '..'), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(config));
}

function parkedOf(name: string): WorkerParked | undefined {
  return readConfig().workers.find((candidate) => candidate.name === name)?.parked;
}

const input = (overrides: Partial<Parameters<typeof relocateTeam>[0]> = {}) => ({
  teamName: TEAM,
  cwd,
  instanceId: INSTANCE,
  cause: 'server_dead' as const,
  ...overrides,
});

beforeEach(() => {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-relocate-')));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  vi.clearAllMocks();
  mocks.state.serverState = 'dead';
  mocks.state.leaderAlive = false;
  mocks.state.liveness.clear();
  mocks.state.pending.clear();
  mocks.state.endResult.clear();
  mocks.state.retire = true;
  mocks.createTeamSession.mockReset();
  mocks.createTeamSession.mockResolvedValue(SESSION);
  mocks.captureTmuxServerIdentity.mockReset();
  mocks.captureTmuxServerIdentity.mockResolvedValue(NEW_SERVER);
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  rmSync(cwd, { recursive: true, force: true });
});

describe('relocateTeam', () => {
  it('moves a team of an earlier boot into a new session and parks its helpers as restarted', async () => {
    writeConfig(baseConfig([running(1), running(2), running(3)]));

    const result = await relocateTeam(input());

    expect(result).toMatchObject({ ok: true });
    const stored = readConfig();
    expect(stored.workers.map((w) => w.parked?.reason)).toEqual(['restart', 'restart', 'restart']);
    expect(stored.workers.every((w) => w.pane_id === undefined)).toBe(true);
    expect(stored.workers.every((w) => w.parked?.cleanup_pending === undefined)).toBe(true);
    expect(stored.sleep?.phase).toBe('waking');
    expect(stored.tmux_server_identity).toEqual(NEW_SERVER);
    expect(stored.tmux_session).toBe(`${TEAM}:0`);
    expect(stored.leader_pane_id).toBe('%9');
    expect(stored.host_boot).toEqual(hostBootNow());
    if (result.ok) {
      expect(result.attach).toContain(`Attach with: tmux -S '/tmp/tmux-new/default' attach -t '${TEAM}:0'`);
      expect(result.attach).toContain('claude --resume session-1');
    }
  });

  it('gives a helper whose launch record cannot be ended cleanup_pending and moves the others', async () => {
    mocks.state.endResult.set('attempt-worker-2', false);
    writeConfig(baseConfig([running(1), running(2), running(3)]));

    const result = await relocateTeam(input());

    expect(result.ok).toBe(true);
    expect(parkedOf('worker-2')?.cleanup_pending).toBe(true);
    expect(parkedOf('worker-1')?.cleanup_pending).toBeUndefined();
    expect(parkedOf('worker-3')?.cleanup_pending).toBeUndefined();
    expect(readConfig().tmux_server_identity).toEqual(NEW_SERVER);
  });

  it('refuses the whole team when a helper is alive after a restart, and writes nothing', async () => {
    mocks.state.liveness.set('worker-2', 'alive');
    writeConfig(baseConfig([running(1), running(2), running(3)]));
    const before = readConfigText();

    const result = await relocateTeam(input());

    expect(result).toMatchObject({ ok: false, reason: 'worker_process_alive' });
    expect(readConfigText()).toBe(before);
    expect(mocks.createTeamSession).not.toHaveBeenCalled();
  });

  it('refuses the whole team when a helper is not proven dead on the same boot, and writes nothing', async () => {
    mocks.state.liveness.set('worker-1', 'unknown');
    writeConfig(baseConfig([running(1), running(2)], { host_boot: sameBoot() }));
    const before = readConfigText();

    const result = await relocateTeam(input());

    expect(result).toMatchObject({ ok: false, reason: 'worker_process_not_proven_dead' });
    expect(result.ok === false && result.message).toContain('worker-1');
    expect(readConfigText()).toBe(before);
    expect(mocks.retireAndCleanupCurrentWorkerLaunchAttempt).not.toHaveBeenCalled();
    expect(mocks.createTeamSession).not.toHaveBeenCalled();
  });

  it('moves a team of the same boot once every helper is proven dead and its launch is retired', async () => {
    mocks.state.liveness.set('worker-1', 'dead');
    mocks.state.liveness.set('worker-2', 'dead');
    writeConfig(baseConfig([running(1), running(2)], { host_boot: sameBoot() }));

    const result = await relocateTeam(input());

    expect(result.ok).toBe(true);
    expect(mocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledTimes(2);
    expect(readConfig().workers.every((w) => w.pane_id === undefined && w.parked?.reason === 'restart')).toBe(true);
  });

  it('refuses the whole team when a launch pointer is unreadable, and writes nothing', async () => {
    mocks.state.pending.set('worker-2', 'invalid');
    writeConfig(baseConfig([running(1), running(2)]));
    const before = readConfigText();

    const result = await relocateTeam(input());

    expect(result).toMatchObject({ ok: false, reason: 'worker_launch_invalid' });
    expect(readConfigText()).toBe(before);
    expect(mocks.endWorkerLaunchOfEarlierBoot).not.toHaveBeenCalled();
    expect(mocks.createTeamSession).not.toHaveBeenCalled();
  });

  it('reports a wake that another live owner is running and writes nothing', async () => {
    writeConfig(baseConfig([running(1)], {
      sleep: { phase: 'waking', reason: 'user', owner: { pid: 1, process_started_at: 'linux:boot-other:1' }, requested_at: NOW, updated_at: NOW },
    }));
    const before = readConfigText();

    const result = await relocateTeam(input());

    expect(result).toMatchObject({ ok: false, reason: 'wake_in_progress' });
    expect(readConfigText()).toBe(before);
  });

  it('refuses a cmux target as unsupported and writes nothing', async () => {
    writeConfig(baseConfig([running(1)]));
    const before = readConfigText();

    const result = await relocateTeam(input({ host: { paneId: 'cmux:%1' } }));

    expect(result).toMatchObject({ ok: false, reason: 'unsupported_multiplexer' });
    expect(readConfigText()).toBe(before);
    expect(mocks.createTeamSession).not.toHaveBeenCalled();
  });

  it('repeats the move from the parked state after the session could not be created', async () => {
    writeConfig(baseConfig([running(1), running(2)]));
    mocks.createTeamSession.mockRejectedValueOnce(new Error('no tmux server'));

    const first = await relocateTeam(input());
    expect(first).toMatchObject({ ok: false, reason: 'team_session_failed' });
    expect(readConfig().workers.every((w) => w.pane_id === undefined && w.parked?.reason === 'restart')).toBe(true);
    expect(readConfig().sleep?.phase).toBe('waking');

    const second = await relocateTeam(input());
    expect(second.ok).toBe(true);
    expect(readConfig().workers.every((w) => w.parked?.reason === 'restart')).toBe(true);
    expect(readConfig().tmux_server_identity).toEqual(NEW_SERVER);
  });

  it('keeps the live window and creates no session when only a cleanup is pending', async () => {
    mocks.state.serverState = 'matching';
    mocks.state.leaderAlive = true;
    writeConfig(baseConfig([
      worker('worker-1', 1, {
        launch_attempt_id: 'attempt-worker-1',
        parked: { pane_id: '%1', reason: 'sleep', interrupted: false, parked_at: NOW, conversation: null, cleanup_pending: true },
      }),
    ], { host_boot: sameBoot() }));

    const result = await relocateTeam(input({ cause: 'cleanup_pending' }));

    expect(result.ok).toBe(true);
    expect(mocks.createTeamSession).not.toHaveBeenCalled();
    expect(parkedOf('worker-1')?.cleanup_pending).toBeUndefined();
    expect(readConfig().tmux_server_identity).toEqual(OLD_SERVER);
  });

  it('judges and parks only the cleanup-pending helper while the live window stays', async () => {
    mocks.state.serverState = 'matching';
    mocks.state.leaderAlive = true;
    writeConfig(baseConfig([
      running(1),
      worker('worker-2', 2, {
        launch_attempt_id: 'attempt-worker-2',
        parked: { pane_id: '%2', reason: 'sleep', interrupted: false, parked_at: NOW, conversation: null, cleanup_pending: true },
      }),
    ], { host_boot: sameBoot() }));

    const result = await relocateTeam(input({ cause: 'cleanup_pending' }));

    expect(result.ok).toBe(true);
    expect(mocks.getWorkerProviderLiveness).not.toHaveBeenCalledWith(TEAM, cwd, INSTANCE, expect.objectContaining({ name: 'worker-1' }));
    expect(mocks.createTeamSession).not.toHaveBeenCalled();
    expect(readConfig().workers.find((w) => w.name === 'worker-1')?.pane_id).toBe('%1');
    expect(parkedOf('worker-2')?.cleanup_pending).toBeUndefined();
  });

  it('refuses a team of the same boot before the manifest is repaired, and writes nothing', async () => {
    mocks.state.liveness.set('worker-1', 'unknown');
    writeConfig(baseConfig([running(1), running(2)], { host_boot: sameBoot() }));
    const manifestPath = absPath(cwd, TeamPaths.manifest(TEAM));
    mkdirSync(join(manifestPath, '..'), { recursive: true });
    writeFileSync(manifestPath, JSON.stringify({
      name: TEAM,
      instance_id: INSTANCE,
      tmux_server_identity: STALE_SERVER,
      tmux_session: `${TEAM}:0`,
      leader_pane_id: '%0',
      workers: [],
    }));
    const before = readConfigText();
    const manifestBefore = readFileSync(manifestPath, 'utf8');

    const result = await relocateTeam(input());

    expect(result).toMatchObject({ ok: false, reason: 'worker_process_not_proven_dead' });
    expect(readConfigText()).toBe(before);
    expect(readFileSync(manifestPath, 'utf8')).toBe(manifestBefore);
    expect(mocks.retireAndCleanupCurrentWorkerLaunchAttempt).not.toHaveBeenCalled();
    expect(mocks.createTeamSession).not.toHaveBeenCalled();
  });
});

describe('parkTeamAfterRestart', () => {
  it('parks a team again without changing its helpers', async () => {
    writeConfig(baseConfig([running(1), running(2)]));

    const first = await parkTeamAfterRestart(TEAM, cwd, INSTANCE, 'asleep');
    const parkedOnce = readConfig().workers.map((w) => w.parked);
    const second = await parkTeamAfterRestart(TEAM, cwd, INSTANCE, 'asleep');

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(readConfig().workers.map((w) => w.parked)).toEqual(parkedOnce);
    expect(readConfig().sleep?.phase).toBe('asleep');
  });

  it('refuses a helper that is alive and writes nothing', async () => {
    mocks.state.liveness.set('worker-1', 'alive');
    writeConfig(baseConfig([running(1)]));
    const before = readConfigText();

    const result = await parkTeamAfterRestart(TEAM, cwd, INSTANCE, 'asleep');

    expect(result).toMatchObject({ ok: false, reason: 'worker_process_alive' });
    expect(readConfigText()).toBe(before);
  });
});

describe('relocationCause', () => {
  it('names an earlier boot, a dead server, and a team whose tmux server cannot be read', async () => {
    expect(await relocationCause(baseConfig([running(1)], { host_boot: earlierBoot() }))).toBe('earlier_boot');
    expect(await relocationCause(baseConfig([running(1)], { host_boot: sameBoot() }))).toBe('server_dead');
    mocks.state.serverState = 'unknown';
    expect(await relocationCause(baseConfig([running(1)], { host_boot: sameBoot() }))).toMatchObject({ reason: 'tmux_state_unknown' });
  });
});
