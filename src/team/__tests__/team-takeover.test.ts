import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readTeamEvents, readTeamEventsByType } from '../events.js';
import { hostBootNow } from '../host-boot.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { executeTeamApiOperation } from '../api-interop.js';
import { addFormerLeaderSession, readTeamConfig, rebindTeamLeaderSession } from '../monitor.js';
import { isFormerLeaderSession, takeoverTeam } from '../team-takeover.js';
import { killTeamSession } from '../tmux-session.js';
import type { TeamLeaderDescription, TeamLeaderReason, TeamLeaderState } from '../team-leader.js';
import type { TeamConfig, TeamLeaderProcess, TeamSleepState, TmuxServerIdentity, WorkerInfo, WorkerParked } from '../types.js';

// The tmux server is a stub: panes live in a map from pane id to `session:window`, and `join-pane` moves a pane between windows.
const state = vi.hoisted(() => ({
  /** Pane id -> `session:window` it is in. */
  panes: new Map<string, string>(),
  /** Every tmux command line the takeover ran. */
  commands: [] as string[],
  /** Every join-pane call, as the command line it ran. */
  joins: [] as string[],
  /** Panes whose join-pane fails. */
  failJoinFrom: new Set<string>(),
  /** Panes that cannot be a join-pane target. */
  failJoinTo: new Set<string>(),
  /** Observed state of the leader process, keyed by pid; a pid not listed is dead. */
  processes: new Map<number, 'matching' | 'dead' | 'unknown'>(),
  /** The leader process of the calling session as currentLeaderProcess reads it; undefined when it cannot be read. */
  leaderProcess: undefined as TeamLeaderProcess | undefined,
  /** Observed state of the team's tmux server. */
  serverObservation: 'matching' as 'matching' | 'dead' | 'unknown',
  /** The tmux server the caller is on, or null when it cannot be read. */
  currentServer: null as TmuxServerIdentity | null,
  /** Mailbox of `leader-fixed`. */
  mailbox: [] as Array<{ message_id: string; from_worker: string; to_worker: string; body: string; created_at: string; delivered_at?: string }>,
}));

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../cli/tmux-utils.js')>()),
  tmuxExecAsync: vi.fn(async (args: string[]) => {
    const [command] = args;
    state.commands.push(args.join(' '));
    if (command === 'display-message') {
      // As tmux does for a pane it does not know: empty fields, exit 0.
      const pane = args[3] as string;
      const window = state.panes.get(pane);
      return { stdout: window === undefined ? '\t:\n' : `${pane}\t${window}\n`, stderr: '' };
    }
    if (command === 'list-panes') {
      // Every pane with the `session:window` it is in: a window exists while a pane is in it, as tmux closes a window with its last pane.
      return { stdout: [...state.panes].map(([pane, window]) => `${pane}\t${window}\n`).join(''), stderr: '' };
    }
    if (command === 'join-pane') {
      const source = args[args.indexOf('-s') + 1] as string;
      const target = args[args.indexOf('-t') + 1] as string;
      state.joins.push(args.join(' '));
      if (state.failJoinFrom.has(source) || state.failJoinTo.has(target)) throw new Error('join-pane failed');
      const window = state.panes.get(target);
      if (window === undefined) throw new Error(`can't find pane: ${target}`);
      state.panes.set(source, window);
      return { stdout: '', stderr: '' };
    }
    if (command === 'select-layout') return { stdout: '', stderr: '' };
    throw new Error(`unexpected tmux command: ${args.join(' ')}`);
  }),
}));

vi.mock('../tmux-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tmux-session.js')>()),
  observeTmuxServerIdentity: vi.fn(async () => state.serverObservation),
  captureTmuxServerIdentity: vi.fn(async () => state.currentServer),
  // The team's leader pane is alive while tmux still has it.
  workerPaneBelongsToOwnedProviderTarget: vi.fn(async (input: { paneId: string }) => state.panes.has(input.paneId)),
  killTeamSession: vi.fn(async () => true),
}));

vi.mock('../team-owner-epoch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-owner-epoch.js')>()),
  observeProcessIdentity: vi.fn((record: { pid: number }) => state.processes.get(record.pid) ?? 'dead'),
}));

// The leader state of the replaced leader is read from state.processes, as the takeover and the rebind see it; describeTeamLeader's own
// readers are covered by team-leader.test.ts. A record without a leader process reads as unknown.
vi.mock('../team-leader.js', async (importOriginal) => {
  const observeTeamLeader = (config: Pick<TeamConfig, 'leader_process'>): TeamLeaderState => {
    if (config.leader_process === undefined) return 'unknown';
    const observed = state.processes.get(config.leader_process.pid) ?? 'dead';
    return observed === 'matching' ? 'alive' : observed;
  };
  return {
    ...(await importOriginal<typeof import('../team-leader.js')>()),
    observeTeamLeader,
    describeTeamLeader: (config: Pick<TeamConfig, 'leader_process'>): TeamLeaderDescription => {
      const observed = observeTeamLeader(config);
      const reason: TeamLeaderReason = observed === 'alive' ? 'same_process' : observed === 'dead' ? 'process_ended' : 'unreadable';
      return { state: observed, reason };
    },
    currentLeaderProcess: () => state.leaderProcess,
  };
});

vi.mock('../team-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-ops.js')>()),
  teamListMailbox: vi.fn(async () => state.mailbox),
}));

const TEAM = 'api';
const INSTANCE = '11111111-1111-4111-8111-111111111111';
const OLD_SESSION = 'a1b2c3d4-old';
const NEW_SESSION = 'session-new';
const OLD_PID = 4242;
// The strict Linux identity is `linux:<boot id>:<start ticks>`; the boot id is a fixed fixture value here.
const BOOT = 'boot-1';
const NEW_PROCESS: TeamLeaderProcess = { pid: 5555, start_identity: `linux:${BOOT}:5555`, boot_id: null, pid_namespace: null };
const SERVER: TmuxServerIdentity = { socket_path: '/tmp/tmux-1000/team', server_pid: 4000, process_started_at: `linux:${BOOT}:4000` };
const TS = '2026-12-31T06:00:00.000Z';
const ATTEMPT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousStateDir: string | undefined;
let previousOmcHome: string | undefined;
let previousSession: string | undefined;

const configPath = (): string => absPath(cwd, TeamPaths.config(TEAM));
const readConfigText = (): string => readFileSync(configPath(), 'utf8');
const readConfigFile = (): TeamConfig & { former_leaders?: Array<{ session_id: string }> } => JSON.parse(readConfigText());

function worker(name: string, paneId: string | undefined): WorkerInfo {
  return {
    name,
    index: Number(name.slice(-1)),
    role: 'executor',
    assigned_tasks: [],
    worker_cli: 'claude',
    launch_attempt_id: ATTEMPT,
    ...(paneId === undefined ? {} : { pane_id: paneId }),
  };
}

/** The team as the old leader left it: two workers beside the leader's pane in `team:0`, the leader's process dead by default. */
function baseConfig(overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name: TEAM,
    instance_id: INSTANCE,
    lifecycle_state: 'active',
    task: 'takeover test',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 2,
    max_workers: 20,
    workers: [worker('worker-1', '%2'), worker('worker-2', '%3')],
    created_at: TS,
    tmux_session: 'team:0',
    tmux_window_owned: false,
    tmux_server_identity: SERVER,
    leader_session_id: OLD_SESSION,
    leader_process: { pid: OLD_PID, start_identity: `linux:${BOOT}:${OLD_PID}`, boot_id: null, pid_namespace: null },
    next_task_id: 1,
    leader_pane_id: '%1',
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

/** The team's panes sit in `team:0`; the caller's pane `%9` is in its own window `leader:0`. */
function placePanes(): void {
  state.panes = new Map([
    ['%1', 'team:0'],
    ['%2', 'team:0'],
    ['%3', 'team:0'],
    ['%9', 'leader:0'],
  ]);
}

function sleepingState(): TeamSleepState {
  return { phase: 'asleep', reason: 'user', owner: { pid: 1, process_started_at: `linux:${BOOT}:1` }, requested_at: TS, updated_at: TS };
}

beforeEach(() => {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-takeover-')));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcHome = process.env.OMC_HOME;
  previousStateDir = process.env.OMC_STATE_DIR;
  previousSession = process.env.CLAUDE_SESSION_ID;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  process.env.OMC_HOME = join(cwd, 'omc-home');
  delete process.env.OMC_STATE_DIR;
  delete process.env.CLAUDE_SESSION_ID;
  vi.clearAllMocks();
  placePanes();
  state.joins = [];
  state.failJoinFrom = new Set();
  state.failJoinTo = new Set();
  state.processes = new Map([[OLD_PID, 'dead']]);
  state.leaderProcess = NEW_PROCESS;
  state.serverObservation = 'matching';
  state.currentServer = SERVER;
  state.mailbox = [];
  state.commands = [];
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = previousOmcHome;
  if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousStateDir;
  if (previousSession === undefined) delete process.env.CLAUDE_SESSION_ID;
  else process.env.CLAUDE_SESSION_ID = previousSession;
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

describe('takeoverTeam', () => {
  it('takes the name as the runtime stores it and does not normalize it: a name typed in capitals is refused as invalid', async () => {
    writeConfig(baseConfig());
    const before = readConfigText();

    await expect(takeoverTeam('API', cwd, { sessionId: NEW_SESSION, paneId: '%9' })).rejects.toThrow('invalid_team_name');
    expect(readConfigText()).toBe(before);
  });

  it('moves two live worker panes into the caller window and records the new leader, its pane and window', async () => {
    writeConfig(baseConfig());

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({
      outcome: 'taken_over',
      moved_panes: ['%2', '%3'],
      previous_leader: { session_id: OLD_SESSION, state: 'dead' },
      next_step: null,
    });
    expect(state.joins).toEqual([
      'join-pane -d -h -s %2 -t %9',
      'join-pane -d -v -s %3 -t %2',
    ]);
    expect(state.panes.get('%2')).toBe('leader:0');
    expect(state.panes.get('%3')).toBe('leader:0');
    const saved = readConfigFile();
    expect(saved).toMatchObject({
      leader_session_id: NEW_SESSION,
      leader_process: NEW_PROCESS,
      leader_pane_id: '%9',
      tmux_session: 'leader:0',
      tmux_window_owned: false,
      instance_id: INSTANCE,
      state_revision: 2,
    });
    expect(saved.former_leaders).toEqual([expect.objectContaining({ session_id: OLD_SESSION })]);
  });

  it('drops the old leader record when the caller process cannot be read', async () => {
    state.leaderProcess = undefined;
    writeConfig(baseConfig({ sleep: sleepingState(), workers: [worker('worker-1', undefined), worker('worker-2', undefined)] }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: null });

    expect(result).toMatchObject({ outcome: 'taken_over', next_step: 'wake', moved_panes: [] });
    expect(readConfigFile()).toMatchObject({ leader_session_id: NEW_SESSION, state_revision: 2 });
    expect(readConfigFile().leader_process).toBeUndefined();
  });

  it('refuses a live leader without --confirm and writes nothing; a wrong id is refused the same way', async () => {
    state.processes = new Map([[OLD_PID, 'matching']]);
    writeConfig(baseConfig());
    const before = readConfigText();

    const bare = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });
    const wrong = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9', confirm: 'deadbeef' });

    expect(bare).toMatchObject({ outcome: 'confirm_required', confirm_token: 'a1b2c3d4', previous_leader: { state: 'alive' } });
    expect(wrong).toMatchObject({ outcome: 'confirm_required', confirm_token: 'a1b2c3d4' });
    expect(readConfigText()).toBe(before);
    expect(state.joins).toEqual([]);
  });

  it('takes over a live leader with the first 8 characters of its id, and names unknown when no id was recorded', async () => {
    state.processes = new Map([[OLD_PID, 'matching']]);
    writeConfig(baseConfig());

    const confirmed = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9', confirm: 'a1b2c3d4' });

    expect(confirmed).toMatchObject({ outcome: 'taken_over', moved_panes: ['%2', '%3'] });
    expect(readConfigFile()).toMatchObject({ leader_session_id: NEW_SESSION, state_revision: 2 });

    writeConfig(baseConfig({ leader_session_id: undefined, leader_process: { pid: OLD_PID, start_identity: `linux:${BOOT}:${OLD_PID}`, boot_id: null, pid_namespace: null } }));
    const unknown = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });
    expect(unknown).toMatchObject({ outcome: 'confirm_required', confirm_token: 'unknown' });
  });

  it('puts the first moved pane back when the second join-pane fails, and leaves the config byte for byte', async () => {
    state.failJoinFrom = new Set(['%3']);
    writeConfig(baseConfig());
    const before = readConfigText();

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({ outcome: 'refused', reason: 'pane_move_failed' });
    expect(state.panes.get('%2')).toBe('team:0');
    expect(state.joins).toEqual([
      'join-pane -d -h -s %2 -t %9',
      'join-pane -d -v -s %3 -t %2',
      'join-pane -d -h -s %2 -t %1',
    ]);
    expect(readConfigText()).toBe(before);
  });

  it('refuses no_tmux_pane for a live team when the caller has no pane of its own, and writes nothing', async () => {
    writeConfig(baseConfig());
    const before = readConfigText();

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: null });

    expect(result).toMatchObject({ outcome: 'refused', reason: 'no_tmux_pane' });
    expect(readConfigText()).toBe(before);
    expect(state.joins).toEqual([]);
  });

  it('takes over a team from an earlier boot without a pane: new session and process, pane and window kept, no join-pane', async () => {
    const now = hostBootNow();
    writeConfig(baseConfig({
      host_boot: { ...now, boot_id: now.boot_id === null ? null : 'earlier-boot-id', boot_time: now.boot_time - 86_400 },
    }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: null });

    expect(result).toMatchObject({ outcome: 'taken_over', next_step: 'wake', moved_panes: [] });
    expect(state.joins).toEqual([]);
    expect(readConfigFile()).toMatchObject({
      leader_session_id: NEW_SESSION,
      leader_process: NEW_PROCESS,
      leader_pane_id: '%1',
      tmux_session: 'team:0',
      state_revision: 2,
    });
  });

  it('takes over an asleep team without a pane: new session and process, pane and window kept, no join-pane', async () => {
    writeConfig(baseConfig({ sleep: sleepingState(), workers: [worker('worker-1', undefined), worker('worker-2', undefined)] }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: null });

    expect(result).toMatchObject({ outcome: 'taken_over', next_step: 'wake', moved_panes: [] });
    expect(state.joins).toEqual([]);
    expect(readConfigFile()).toMatchObject({
      leader_session_id: NEW_SESSION,
      leader_process: NEW_PROCESS,
      leader_pane_id: '%1',
      tmux_session: 'team:0',
      sleep: expect.objectContaining({ phase: 'asleep' }),
      state_revision: 2,
    });
  });

  it('refuses a live team on another tmux server, naming the socket and session to attach to', async () => {
    writeConfig(baseConfig());
    state.currentServer = { socket_path: '/tmp/tmux-1000/other', server_pid: 5000, process_started_at: `linux:${BOOT}:5000` };
    const before = readConfigText();

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({
      outcome: 'refused',
      reason: 'tmux_server_mismatch',
      attach_to: { socket_path: SERVER.socket_path, session: 'team' },
    });
    expect(readConfigText()).toBe(before);
    expect(state.joins).toEqual([]);
  });

  it('ignores a worker pane that is gone: the live one moves, the gone one is in neither list', async () => {
    state.panes.delete('%3');
    writeConfig(baseConfig());

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({ outcome: 'taken_over', moved_panes: ['%2'] });
    expect(state.joins).toEqual(['join-pane -d -h -s %2 -t %9']);
    expect(readConfigFile()).toMatchObject({ leader_session_id: NEW_SESSION, state_revision: 2 });
  });

  it('reports panes_moved_partially with moved_panes in the caller window and left_panes outside it', async () => {
    state.failJoinFrom = new Set(['%3']);
    state.failJoinTo = new Set(['%1']);
    writeConfig(baseConfig());

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({
      outcome: 'panes_moved_partially',
      reason: 'pane_move_failed',
      moved_panes: ['%2'],
      left_panes: ['%3'],
    });
    expect(state.panes.get('%2')).toBe('leader:0');
    expect(state.panes.get('%3')).toBe('team:0');
    expect(readConfigFile()).toMatchObject({ leader_session_id: OLD_SESSION, state_revision: 1 });
  });

  it('refuses a caller whose pane is recorded as a worker pane, and writes nothing', async () => {
    writeConfig(baseConfig());
    const before = readConfigText();

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%2' });

    expect(result).toMatchObject({ outcome: 'refused', reason: 'caller_pane_is_worker' });
    expect(readConfigText()).toBe(before);
    expect(state.joins).toEqual([]);
  });

  it('names wake, not shutdown, when the team tmux server is dead', async () => {
    state.serverObservation = 'dead';
    writeConfig(baseConfig());

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: null });

    expect(result).toMatchObject({ outcome: 'taken_over', next_step: 'wake' });
  });

  it('sends a sleeping team whose old leader pane is gone back to a takeover from its own server', async () => {
    state.panes.delete('%1');
    writeConfig(baseConfig({ sleep: sleepingState(), workers: [worker('worker-1', undefined), worker('worker-2', undefined)] }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: null });

    expect(result).toMatchObject({ outcome: 'taken_over', next_step: 'takeover_from_team_server' });
  });

  it('refuses a worker pane id of another tmux server as the server mismatch of a live team, not as the worker pane', async () => {
    state.currentServer = { socket_path: '/tmp/tmux-1000/other', server_pid: 5000, process_started_at: `linux:${BOOT}:5000` };
    writeConfig(baseConfig());
    const before = readConfigText();

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%2' });

    expect(result).toMatchObject({ outcome: 'refused', reason: 'tmux_server_mismatch' });
    expect(readConfigText()).toBe(before);
  });

  it('takes over a dead team server from another server, though the caller pane id is a worker pane of the team', async () => {
    state.serverObservation = 'dead';
    state.currentServer = { socket_path: '/tmp/tmux-1000/other', server_pid: 5000, process_started_at: `linux:${BOOT}:5000` };
    writeConfig(baseConfig());

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%2' });

    expect(result).toMatchObject({ outcome: 'taken_over', next_step: 'wake' });
    expect(readConfigFile()).toMatchObject({ leader_session_id: NEW_SESSION, state_revision: 2 });
  });

  it('takes over an asleep team from a caller on the team server, names the old window it leaves open and closes nothing', async () => {
    state.panes = new Map([['%1', 'team:0'], ['%9', 'leader:0']]);
    writeConfig(baseConfig({
      sleep: sleepingState(),
      tmux_window_owned: true,
      workers: [worker('worker-1', undefined), worker('worker-2', undefined)],
    }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({ outcome: 'taken_over', next_step: 'wake', moved_panes: [], former_window_kept: 'team:0' });
    expect(readConfigFile()).toMatchObject({ leader_pane_id: '%9', tmux_session: 'leader:0', sleep: expect.objectContaining({ phase: 'asleep' }) });
    expect(killTeamSession).not.toHaveBeenCalled();
    expect(state.commands.filter((command) => command.startsWith('kill-'))).toEqual([]);
  });

  it('never closes the team own window, even when only the old leader placeholder is left in it, and names it', async () => {
    writeConfig(baseConfig({ tmux_window_owned: true }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({ outcome: 'taken_over', moved_panes: ['%2', '%3'], former_window_kept: 'team:0' });
    expect(state.panes.get('%1')).toBe('team:0');
    expect(killTeamSession).not.toHaveBeenCalled();
    expect(state.commands.filter((command) => command.startsWith('kill-'))).toEqual([]);
  });

  it('does not name the old leader window once it is gone', async () => {
    state.panes.delete('%1');
    writeConfig(baseConfig({ tmux_window_owned: true }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({ outcome: 'taken_over', moved_panes: ['%2', '%3'] });
    expect(result).not.toHaveProperty('former_window_kept');
    expect(state.commands.filter((command) => command.startsWith('kill-'))).toEqual([]);
  });

  it('does not name the old window when the old leader pane is gone, though another pane of the user is still in it', async () => {
    state.panes.delete('%1');
    state.panes.set('%7', 'team:0');
    writeConfig(baseConfig({ tmux_window_owned: true }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({ outcome: 'taken_over', moved_panes: ['%2', '%3'] });
    expect(result).not.toHaveProperty('former_window_kept');
  });

  it('names the window the old leader pane is in now, when that is not the team window', async () => {
    state.panes.set('%1', 'old:2');
    writeConfig(baseConfig({ tmux_window_owned: true }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({ outcome: 'taken_over', former_window_kept: 'old:2' });
    expect(killTeamSession).not.toHaveBeenCalled();
  });

  it('names the team own window when another pane is still in it', async () => {
    state.panes.set('%7', 'team:0');
    writeConfig(baseConfig({ tmux_window_owned: true }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({ outcome: 'taken_over', former_window_kept: 'team:0' });
    expect(killTeamSession).not.toHaveBeenCalled();
  });

  it('does not name the window of a split-pane team, which the user owns', async () => {
    writeConfig(baseConfig());

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).not.toHaveProperty('former_window_kept');
    expect(killTeamSession).not.toHaveBeenCalled();
    expect(state.commands.filter((command) => command.startsWith('kill-'))).toEqual([]);
  });

  it('names wake, not shutdown, when a helper of an asleep team has a cleanup pending', async () => {
    const pending: WorkerParked = { pane_id: '%5', reason: 'sleep', interrupted: false, parked_at: TS, conversation: null, cleanup_pending: true };
    writeConfig(baseConfig({
      sleep: sleepingState(),
      workers: [{ ...worker('worker-1', undefined), parked: pending }, worker('worker-2', undefined)],
    }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: null });

    expect(result).toMatchObject({ outcome: 'taken_over', next_step: 'wake', moved_panes: [] });
  });

  it('names the tmux server check, not wake, when the team server state cannot be read', async () => {
    state.serverObservation = 'unknown';
    writeConfig(baseConfig({ sleep: sleepingState(), workers: [worker('worker-1', undefined), worker('worker-2', undefined)] }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: null });

    expect(result).toMatchObject({ outcome: 'taken_over', next_step: 'check_tmux_server', moved_panes: [] });
  });

  it('lets the replaced session be refused by the team API and still reads the task list', async () => {
    writeConfig(baseConfig());
    const takeover = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });
    expect(takeover).toMatchObject({ outcome: 'taken_over' });
    process.env.CLAUDE_SESSION_ID = OLD_SESSION;

    const write = await executeTeamApiOperation('create-task', { team_name: TEAM, subject: 'late', description: 'late' }, cwd);
    const read = await executeTeamApiOperation('list-tasks', { team_name: TEAM }, cwd);

    expect(await isFormerLeaderSession(TEAM, cwd, OLD_SESSION)).toBe(true);
    expect(await isFormerLeaderSession(TEAM, cwd, NEW_SESSION)).toBe(false);
    expect(write).toMatchObject({ ok: false, error: { code: 'leader_moved' } });
    expect(read.ok).toBe(true);
  });
});

describe('former leader records', () => {
  it('keeps the first former leader through more than ten replacements, and the config stays readable', async () => {
    writeConfig(baseConfig({ leader_session_id: NEW_SESSION, former_leaders: [{ session_id: OLD_SESSION, replaced_at: TS }] }));

    let replaced = OLD_SESSION;
    for (let index = 1; index <= 11; index++) {
      const successor = `session-${index}`;
      expect(await addFormerLeaderSession(TEAM, cwd, replaced, successor)).toBe(true);
      replaced = successor;
    }

    const config = await readTeamConfig(TEAM, cwd);
    expect(config?.former_leaders?.map((leader) => leader.session_id)).toHaveLength(12);
    expect(config?.former_leaders?.[0]?.session_id).toBe(OLD_SESSION);
    expect(await isFormerLeaderSession(TEAM, cwd, OLD_SESSION)).toBe(true);
  });
});

describe('rebindTeamLeaderSession', () => {
  it('does not take the team from a live leader of another pid when the reading has no process', async () => {
    state.processes = new Map([[OLD_PID, 'matching']]);
    writeConfig(baseConfig());
    const before = readConfigText();

    expect(await rebindTeamLeaderSession(TEAM, cwd, OLD_SESSION, NEW_SESSION, { pid: NEW_PROCESS.pid })).toBe(false);
    expect(readConfigText()).toBe(before);
  });

  it('moves the team when the reading has no process but has the recorded pid, keeping the recorded process', async () => {
    state.processes = new Map([[OLD_PID, 'matching']]);
    writeConfig(baseConfig());

    expect(await rebindTeamLeaderSession(TEAM, cwd, OLD_SESSION, NEW_SESSION, { pid: OLD_PID })).toBe(true);
    expect(readConfigFile()).toMatchObject({
      leader_session_id: NEW_SESSION,
      leader_process: expect.objectContaining({ pid: OLD_PID }),
      state_revision: 2,
    });
  });
});

describe('isFormerLeaderSession', () => {
  it('refuses a replaced session that the raw config.json lists when the strict read fails on a corrupt manifest', async () => {
    vi.stubEnv('OMC_TEAM_STRICT_MANIFEST_READ', '1');
    writeConfig(baseConfig({ leader_session_id: NEW_SESSION, former_leaders: [{ session_id: OLD_SESSION, replaced_at: TS }] }));
    writeFileSync(absPath(cwd, TeamPaths.manifest(TEAM)), '{not json');

    expect(await isFormerLeaderSession(TEAM, cwd, OLD_SESSION)).toBe(true);
    expect(await isFormerLeaderSession(TEAM, cwd, NEW_SESSION)).toBe(false);
  });

  it('does not refuse a session that an older config without former leaders does not list, with or without a strict read', async () => {
    writeConfig(baseConfig({ leader_session_id: NEW_SESSION }));
    expect(await isFormerLeaderSession(TEAM, cwd, OLD_SESSION)).toBe(false);

    vi.stubEnv('OMC_TEAM_STRICT_MANIFEST_READ', '1');
    writeFileSync(absPath(cwd, TeamPaths.manifest(TEAM)), '{not json');
    expect(await isFormerLeaderSession(TEAM, cwd, OLD_SESSION)).toBe(false);
  });

  it('does not refuse when config.json cannot be read at all', async () => {
    writeConfig(baseConfig({ leader_session_id: NEW_SESSION, former_leaders: [{ session_id: OLD_SESSION, replaced_at: TS }] }));
    writeFileSync(configPath(), '{not json');

    expect(await isFormerLeaderSession(TEAM, cwd, OLD_SESSION)).toBe(false);
  });
});

describe('the team_takeover event and append-event', () => {
  it('records one team_takeover event after the new leader is saved, naming the state of the previous leader', async () => {
    writeConfig(baseConfig());

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({ outcome: 'taken_over', previous_leader: { state: 'dead' } });
    const events = await readTeamEventsByType(TEAM, 'team_takeover', cwd);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'team_takeover', worker: 'leader-fixed', reason: 'previous_leader:dead' });
  });

  it('records no event when the current leader takes the team again', async () => {
    writeConfig(baseConfig({ leader_session_id: NEW_SESSION }));

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({ outcome: 'taken_over', previous_leader: { session_id: NEW_SESSION, state: 'same' } });
    expect(await readTeamEvents(TEAM, cwd)).toEqual([]);
  });

  it('records no event when the takeover stops for a confirmation', async () => {
    state.processes = new Map([[OLD_PID, 'matching']]);
    writeConfig(baseConfig());
    const before = readConfigText();

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({ outcome: 'confirm_required' });
    expect(readConfigText()).toBe(before);
    expect(await readTeamEvents(TEAM, cwd)).toEqual([]);
  });

  it('keeps the takeover result when the event cannot be written', async () => {
    writeConfig(baseConfig());
    // The events log is a directory, so the append fails while the takeover itself is saved.
    mkdirSync(absPath(cwd, TeamPaths.events(TEAM)), { recursive: true });

    const result = await takeoverTeam(TEAM, cwd, { sessionId: NEW_SESSION, paneId: '%9' });

    expect(result).toMatchObject({ outcome: 'taken_over' });
    expect(readConfigFile().leader_session_id).toBe(NEW_SESSION);
  });

  it.each(['team_sleep', 'team_wake', 'team_takeover'])('refuses append-event of %s from any caller, and records nothing', async (type) => {
    writeConfig(baseConfig());

    const result = await executeTeamApiOperation('append-event', { team_name: TEAM, type, worker: 'leader-fixed' }, cwd);

    expect(result).toEqual({
      ok: false,
      operation: 'append-event',
      error: {
        code: 'event_type_reserved',
        message: `${type} is written only by OMC itself, when a team sleeps, wakes or changes its leader; append-event cannot record it`,
      },
    });
    expect(await readTeamEvents(TEAM, cwd)).toEqual([]);
  });

  it('names only the event types append-event accepts when the type is not one of them', async () => {
    writeConfig(baseConfig());

    const result = await executeTeamApiOperation('append-event', { team_name: TEAM, type: 'no_such_event', worker: 'leader-fixed' }, cwd);

    expect(result).toEqual({
      ok: false,
      operation: 'append-event',
      error: {
        code: 'invalid_input',
        message: 'type must be one of: task_completed, task_failed, worker_idle, worker_stopped, message_received, shutdown_ack, shutdown_gate, shutdown_gate_forced, approval_decision, team_leader_nudge',
      },
    });
    expect(await readTeamEvents(TEAM, cwd)).toEqual([]);
  });

  it('still records an ordinary event type through append-event', async () => {
    writeConfig(baseConfig());

    const result = await executeTeamApiOperation('append-event', { team_name: TEAM, type: 'team_leader_nudge', worker: 'leader-fixed', reason: 'check' }, cwd);

    expect(result).toMatchObject({ ok: true, operation: 'append-event' });
    expect(await readTeamEventsByType(TEAM, 'team_leader_nudge', cwd)).toHaveLength(1);
  });
});
