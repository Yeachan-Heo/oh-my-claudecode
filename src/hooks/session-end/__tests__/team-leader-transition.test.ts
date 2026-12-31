import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveSessionStatePaths } from '../../../lib/worktree-paths.js';

vi.mock('../callbacks.js', () => ({
  triggerStopCallbacks: vi.fn(async () => undefined),
}));

vi.mock('../../../notifications/index.js', () => ({
  notify: vi.fn(async () => undefined),
}));

vi.mock('../../../tools/python-repl/bridge-manager.js', () => ({
  cleanupBridgeSessions: vi.fn(async () => ({
    requestedSessions: 0,
    foundSessions: 0,
    terminatedSessions: 0,
    errors: [],
  })),
}));

const runtimeMocks = vi.hoisted(() => ({
  shutdownTeamV2: vi.fn(async () => ({ outcome: 'cleaned' as const })),
}));

vi.mock('../../../team/runtime-v2.js', async (_importOriginal) => {
  const actual = await vi.importActual<typeof import('../../../team/runtime-v2.js')>(
    '../../../team/runtime-v2.js',
  );
  return {
    ...actual,
    shutdownTeamV2: runtimeMocks.shutdownTeamV2,
  };
});

const handoverMocks = vi.hoisted(() => ({
  failRebind: false,
  beforeRebind: null as null | (() => void),
  probe: vi.fn(),
  /** When set, every pid's start identity is a Windows-style token, for the tests that stub the platform to win32. */
  windowsIdentity: false,
  /** When set, the start identity of the parent process cannot be read: a probe that failed says nothing about the process. */
  strictUnreadable: false,
}));

vi.mock('../../../team/monitor.js', async () => {
  const actual = await vi.importActual<typeof import('../../../team/monitor.js')>('../../../team/monitor.js');
  return {
    ...actual,
    rebindTeamLeaderSession: async (...args: Parameters<typeof actual.rebindTeamLeaderSession>) => {
      if (handoverMocks.failRebind) throw new Error('rebind failed');
      handoverMocks.beforeRebind?.();
      return actual.rebindTeamLeaderSession(...args);
    },
  };
});

vi.mock('../../../team/team-owner-epoch.js', async () => {
  const actual = await vi.importActual<typeof import('../../../team/team-owner-epoch.js')>('../../../team/team-owner-epoch.js');
  return {
    ...actual,
    currentProcessStartIdentity: (pid?: number, timeoutMs?: number) => {
      handoverMocks.probe(pid, timeoutMs);
      if (handoverMocks.strictUnreadable && pid === process.ppid) return null;
      if (handoverMocks.windowsIdentity) return `win32:${pid ?? process.pid}`;
      return actual.currentProcessStartIdentity(pid, timeoutMs);
    },
    currentStrictProcessStartIdentity: (pid?: number) =>
      handoverMocks.strictUnreadable ? null : actual.currentStrictProcessStartIdentity(pid),
  };
});

const leaderMocks = vi.hoisted(() => ({
  process: undefined as TeamLeaderProcess | undefined,
  /** The timeout of every currentLeaderProcess call, in call order. */
  calls: [] as Array<number | undefined>,
  /** The pid and start identity of every leaderProcessFromStart call, in call order: the hook's host read, taken as the leader. */
  fromStart: [] as Array<[number, string | null]>,
}));

// The record of this hook's host is built by the same stub as the record of the current process: both answer leaderMocks.process.
vi.mock('../../../team/team-leader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../team/team-leader.js')>()),
  currentLeaderProcess: (timeoutMs?: number) => {
    leaderMocks.calls.push(timeoutMs);
    return leaderMocks.process;
  },
  leaderProcessFromStart: (pid: number, startIdentity: string | null) => {
    leaderMocks.fromStart.push([pid, startIdentity]);
    return leaderMocks.process;
  },
}));

import type { TeamConfig, TeamLeaderProcess } from '../../../team/types.js';
import { hostBootNow } from '../../../team/host-boot.js';
import { describeTeamLeader } from '../../../team/team-leader.js';
import { rebindTeamLeaderSession } from '../../../team/monitor.js';
import { absPath, TeamPaths } from '../../../team/state-paths.js';
import { currentStrictProcessStartIdentity, PROCESS_START_PROBE_TIMEOUT_MS } from '../../../team/team-owner-epoch.js';
import { cleanupSessionOwnedTeams, rebindSessionOwnedTeamsOnTransition } from '../index.js';
import { recordTeamLeaderTransition, teamTransitionMarkerPath } from '../team-leader-transition.js';
import { prepareCoreManifest } from '../cleanup-manifest.js';
import { executeSessionEndAction } from '../worker.js';

const TEAM = 'handover-team';
const INSTANCE = '11111111-1111-4111-8111-111111111111';
const OLD_SESSION = '22222222-2222-4222-8222-222222222221';
const NEW_SESSION = '22222222-2222-4222-8222-222222222222';
const SUCCESSOR_SESSION = '22222222-2222-4222-8222-222222222223';
// Pids that do not exist: a record of a process that ended, whatever the test machine's process table holds.
const PREVIOUS_PROCESS: TeamLeaderProcess = { pid: 2147483646, start_identity: 'linux:boot-1:2147483646', boot_id: null, pid_namespace: null };
const NEW_PROCESS: TeamLeaderProcess = { pid: 2147483645, start_identity: 'linux:boot-1:2147483645', boot_id: null, pid_namespace: null };

let dir: string;
let previousOwnerPid: string | undefined;

function markerPath(): string {
  return path.join(dir, '.omc', 'state', 'team-leader-transition', `${process.pid}.json`);
}

function readConfig(): {
  leader_session_id?: string;
  leader_process?: TeamLeaderProcess;
  former_leaders?: Array<{ session_id: string }>;
  host_boot?: TeamConfig['host_boot'];
  state_revision: number;
} {
  return JSON.parse(fs.readFileSync(absPath(dir, TeamPaths.config(TEAM)), 'utf8'));
}

/** Merges `fields` into the team config on disk, as a later writer of the config would. */
function patchConfig(fields: Record<string, unknown>): void {
  const configPath = absPath(dir, TeamPaths.config(TEAM));
  fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(configPath, 'utf8')), ...fields }));
}

function writeTeam(leaderSessionId: string, leaderProcess?: TeamLeaderProcess): void {
  const configPath = absPath(dir, TeamPaths.config(TEAM));
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({
    name: TEAM,
    task: 'handover',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    created_at: new Date().toISOString(),
    tmux_session: `${TEAM}:0`,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
    instance_id: INSTANCE,
    leader_session_id: leaderSessionId,
    ...(leaderProcess ? { leader_process: leaderProcess } : {}),
  }));
  const manifestPath = absPath(dir, TeamPaths.manifest(TEAM));
  fs.writeFileSync(manifestPath, JSON.stringify({
    name: TEAM,
    instance_id: INSTANCE,
    leader: { worker_id: 'leader', role: 'leader', session_id: leaderSessionId },
  }));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-team-leader-transition-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  previousOwnerPid = process.env.OMC_SESSION_OWNER_PID;
  process.env.OMC_SESSION_OWNER_PID = String(process.pid);
  runtimeMocks.shutdownTeamV2.mockClear();
  handoverMocks.windowsIdentity = false;
  handoverMocks.strictUnreadable = false;
  leaderMocks.process = NEW_PROCESS;
  leaderMocks.calls.length = 0;
  leaderMocks.fromStart.length = 0;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (previousOwnerPid === undefined) delete process.env.OMC_SESSION_OWNER_PID;
  else process.env.OMC_SESSION_OWNER_PID = previousOwnerPid;
});

describe('team leader handover on /clear and /resume', () => {
  it('clear moves the team to the successor session and consumes the marker', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, leader_process: NEW_PROCESS, state_revision: 2 });
    expect(JSON.parse(fs.readFileSync(absPath(dir, TeamPaths.manifest(TEAM)), 'utf8')).leader.session_id).toBe(NEW_SESSION);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('clear drops the old process record when the new process cannot be read', async () => {
    writeTeam(OLD_SESSION, PREVIOUS_PROCESS);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    leaderMocks.process = undefined;

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, state_revision: 2 });
    expect(readConfig().leader_process).toBeUndefined();
  });

  it('resume moves the team the same way and records the new process with it', async () => {
    writeTeam(OLD_SESSION, PREVIOUS_PROCESS);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'resume');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'resume')).resolves.toEqual([TEAM]);
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, leader_process: NEW_PROCESS, state_revision: 2 });
  });

  it('resume of the session that already leads the team changes only the process, not the session', async () => {
    writeTeam(NEW_SESSION, PREVIOUS_PROCESS);

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'resume')).resolves.toEqual([]);
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, leader_process: NEW_PROCESS, state_revision: 2 });
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it.skipIf(currentStrictProcessStartIdentity() === null)('resume keeps the recorded leader process of a team while that process still runs', async () => {
    // The recorded process is this test process: its strict identity matches, so the record is alive and stays.
    const live: TeamLeaderProcess = { pid: process.pid, start_identity: currentStrictProcessStartIdentity()!, boot_id: null, pid_namespace: null };
    writeTeam(NEW_SESSION, live);

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'resume')).resolves.toEqual([]);
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, leader_process: live, state_revision: 1 });
  });

  it.skipIf(currentStrictProcessStartIdentity() === null)('clear keeps the record of a leader that still runs when the new process cannot be read', async () => {
    const live: TeamLeaderProcess = { pid: process.pid, start_identity: currentStrictProcessStartIdentity()!, boot_id: null, pid_namespace: null };
    writeTeam(OLD_SESSION, live);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    leaderMocks.process = undefined;

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, leader_process: live, state_revision: 2 });
  });

  it.skipIf(currentStrictProcessStartIdentity(process.ppid) === null)('resume keeps the record of a leader whose start identity cannot be read', async () => {
    // The recorded process is this test's parent. Its identity cannot be read, so the record may still run and stays.
    const live: TeamLeaderProcess = { pid: process.ppid, start_identity: currentStrictProcessStartIdentity(process.ppid)!, boot_id: null, pid_namespace: null };
    writeTeam(NEW_SESSION, live);
    handoverMocks.strictUnreadable = true;
    try {
      await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'resume')).resolves.toEqual([]);
    } finally {
      handoverMocks.strictUnreadable = false;
    }
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, leader_process: live, state_revision: 1 });
  });

  it('on Windows the leader record is built from the host start the hand-over read, not probed again', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    handoverMocks.windowsIdentity = true;
    try {
      writeTeam(OLD_SESSION);
      recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

      await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
      expect(readConfig().leader_process).toMatchObject(NEW_PROCESS);
      expect(leaderMocks.calls).toEqual([]);
      expect(leaderMocks.fromStart).toEqual([[process.pid, `win32:${process.pid}`]]);
    } finally {
      handoverMocks.windowsIdentity = false;
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
  });

  it.skipIf(process.platform === 'win32')('resume reads the leader process once, with the hook timeout, for the team it writes', async () => {
    writeTeam(NEW_SESSION, PREVIOUS_PROCESS);

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'resume')).resolves.toEqual([]);
    expect(leaderMocks.calls).toEqual([PROCESS_START_PROBE_TIMEOUT_MS]);
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, leader_process: NEW_PROCESS, state_revision: 2 });
  });

  it('clear with no team to move reads no leader process', async () => {
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
    expect(leaderMocks.calls).toEqual([]);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('resume skips a team that only the mode state names and that has no config, without a message on stderr', async () => {
    fs.mkdirSync(path.join(dir, '.omc', 'state', 'team', 'bare-team'), { recursive: true });
    const teamStatePath = resolveSessionStatePaths('team', NEW_SESSION, dir).sessionScoped;
    fs.mkdirSync(path.dirname(teamStatePath), { recursive: true });
    fs.writeFileSync(teamStatePath, JSON.stringify({ active: true, session_id: NEW_SESSION, team_name: 'bare-team', current_phase: 'team-exec' }));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'resume')).resolves.toEqual([]);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });

  it('the successor session can close the team that was moved to it', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    await rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear');

    await cleanupSessionOwnedTeams(dir, NEW_SESSION, [], 'other');

    expect(runtimeMocks.shutdownTeamV2).toHaveBeenCalledWith(TEAM, dir, { instanceId: INSTANCE, force: true, timeoutMs: 0, closedBy: 'leader-session-ended' });
  });

  it('the session that was replaced does not close a team taken over from it, even when its mode state still names the team', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    await rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear');
    const teamStatePath = resolveSessionStatePaths('team', OLD_SESSION, dir).sessionScoped;
    fs.mkdirSync(path.dirname(teamStatePath), { recursive: true });
    fs.writeFileSync(teamStatePath, JSON.stringify({ active: true, session_id: OLD_SESSION, team_name: TEAM, current_phase: 'team-exec' }));

    await cleanupSessionOwnedTeams(dir, OLD_SESSION, [TEAM], 'other');

    expect(runtimeMocks.shutdownTeamV2).not.toHaveBeenCalled();
    expect(readConfig().leader_session_id).toBe(NEW_SESSION);
  });

  it('a process that is not the recorded host does not take the team over', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    // A copy of the marker under the pid of the parent process: a process that is not the recorded host must not consume it.
    const foreignMarker = teamTransitionMarkerPath(dir, process.ppid);
    fs.mkdirSync(path.dirname(foreignMarker), { recursive: true });
    fs.copyFileSync(markerPath(), foreignMarker);
    process.env.OMC_SESSION_OWNER_PID = String(process.ppid);

    await expect(rebindSessionOwnedTeamsOnTransition(dir, SUCCESSOR_SESSION, 'clear')).resolves.toEqual([]);
    expect(readConfig().leader_session_id).toBe(OLD_SESSION);
    expect(fs.existsSync(foreignMarker)).toBe(false);
  });

  it('a marker whose host start identity differs from the live host does not act', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    const marker = JSON.parse(fs.readFileSync(markerPath(), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(markerPath(), JSON.stringify({ ...marker, host_started_at: 'linux:1' }));

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
    expect(readConfig().leader_session_id).toBe(OLD_SESSION);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('a stale marker does not act', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    const marker = JSON.parse(fs.readFileSync(markerPath(), 'utf8')) as { sessions: Array<{ ended_at: string }> };
    for (const end of marker.sessions) end.ended_at = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    fs.writeFileSync(markerPath(), JSON.stringify(marker));

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
    expect(readConfig().leader_session_id).toBe(OLD_SESSION);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('an end counts for 30 minutes from its own end, not from a later end on the host', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    const marker = JSON.parse(fs.readFileSync(markerPath(), 'utf8')) as { sessions: Array<{ ended_at: string }> };
    for (const end of marker.sessions) end.ended_at = new Date(Date.now() - 31 * 60_000).toISOString();
    fs.writeFileSync(markerPath(), JSON.stringify(marker));
    recordTeamLeaderTransition(dir, SUCCESSOR_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
    expect(readConfig().leader_session_id).toBe(OLD_SESSION);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('a team name from mode state is not handed over when the team has no directory', async () => {
    const teamStatePath = resolveSessionStatePaths('team', OLD_SESSION, dir).sessionScoped;
    fs.mkdirSync(path.dirname(teamStatePath), { recursive: true });
    fs.writeFileSync(teamStatePath, JSON.stringify({ active: true, session_id: OLD_SESSION, team_name: 'ghost-team', current_phase: 'team-exec' }));
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('a team directory without config or manifest counts, so its hand-over fails and the marker stays', async () => {
    fs.mkdirSync(path.join(dir, '.omc', 'state', 'team', 'bare-team'), { recursive: true });
    const teamStatePath = resolveSessionStatePaths('team', OLD_SESSION, dir).sessionScoped;
    fs.mkdirSync(path.dirname(teamStatePath), { recursive: true });
    fs.writeFileSync(teamStatePath, JSON.stringify({ active: true, session_id: OLD_SESSION, team_name: 'bare-team', current_phase: 'team-exec' }));
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
    expect(fs.existsSync(markerPath())).toBe(true);
  });

  it('a consumed marker does not act a second time', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    await rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear');

    writeTeam(OLD_SESSION); // led by the old session again: only a consumed marker could move it
    await expect(rebindSessionOwnedTeamsOnTransition(dir, SUCCESSOR_SESSION, 'clear')).resolves.toEqual([]);
    expect(readConfig().leader_session_id).toBe(OLD_SESSION);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('a second end before the hand-over keeps the first leader session in the marker', async () => {
    const middleSession = '22222222-2222-4222-8222-222222222224';
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    recordTeamLeaderTransition(dir, middleSession, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    expect(readConfig().leader_session_id).toBe(NEW_SESSION);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('a failed hand-over keeps the marker for the next SessionStart of the host', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    handoverMocks.failRebind = true;
    try {
      await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`team ${TEAM}`));
    } finally {
      handoverMocks.failRebind = false;
      stderr.mockRestore();
    }
    expect(readConfig().leader_session_id).toBe(OLD_SESSION);
    expect(fs.existsSync(markerPath())).toBe(true);

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    expect(readConfig().leader_session_id).toBe(NEW_SESSION);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('an end whose host start cannot be read records no marker and says so', () => {
    writeTeam(OLD_SESSION);
    const unknownHostPid = 2147483646;
    process.env.OMC_SESSION_OWNER_PID = String(unknownHostPid);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('team leader hand-over'));
    } finally {
      stderr.mockRestore();
    }
    expect(fs.existsSync(teamTransitionMarkerPath(dir, unknownHostPid))).toBe(false);
  });

  it('the record and the hand-over probe the host start with the hook timeout', async () => {
    handoverMocks.probe.mockClear();
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    await rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear');

    expect(handoverMocks.probe).toHaveBeenCalledWith(process.pid, PROCESS_START_PROBE_TIMEOUT_MS);
    expect(handoverMocks.probe.mock.calls.every(([, timeoutMs]) => timeoutMs === PROCESS_START_PROBE_TIMEOUT_MS)).toBe(true);
  });

  it('outside git the marker and the team live under the home state anchor, and nothing lands in the directory or the process directory', async () => {
    // beforeEach makes dir a repository; remove its .git so dir is a plain directory.
    fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-team-leader-home-'));
    const processMarkerDir = path.join(process.cwd(), '.omc', 'state', 'team-leader-transition');
    const processMarkerDirExisted = fs.existsSync(processMarkerDir);
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      const marker = teamTransitionMarkerPath(dir, process.pid);
      expect(marker).toBe(path.join(home, '.omc', 'state', 'team-leader-transition', `${process.pid}.json`));

      writeTeam(OLD_SESSION);
      recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.existsSync(path.join(dir, '.omc'))).toBe(false);

      await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
      expect(readConfig().leader_session_id).toBe(NEW_SESSION);
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(processMarkerDir)).toBe(processMarkerDirExisted);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('a session end that lands during the hand-over stays in the marker', async () => {
    const laterSession = '22222222-2222-4222-8222-222222222224';
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    handoverMocks.beforeRebind = () => recordTeamLeaderTransition(dir, laterSession, 'clear');
    try {
      await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    } finally {
      handoverMocks.beforeRebind = null;
    }
    expect(readConfig().leader_session_id).toBe(NEW_SESSION);
    expect(JSON.parse(fs.readFileSync(markerPath(), 'utf8')).sessions.map((end: { session_id: string }) => end.session_id)).toEqual([laterSession]);
  });

  it('a team led by a session the left-over marker does not name is waited for until that end is recorded', async () => {
    const laterSession = '22222222-2222-4222-8222-222222222224';
    writeTeam(laterSession);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    const writer = setTimeout(() => recordTeamLeaderTransition(dir, laterSession, 'clear'), 100);
    try {
      await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    } finally {
      clearTimeout(writer);
    }
    expect(readConfig().leader_session_id).toBe(NEW_SESSION);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('a team whose config is missing is not counted as handed over: the marker stays', async () => {
    writeTeam(OLD_SESSION);
    fs.rmSync(absPath(dir, TeamPaths.config(TEAM)));
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
    expect(fs.existsSync(markerPath())).toBe(true);
  });

  it('a team with unreadable config and manifest is reported and keeps the marker', async () => {
    writeTeam(OLD_SESSION);
    fs.writeFileSync(absPath(dir, TeamPaths.config(TEAM)), '{not json');
    fs.writeFileSync(absPath(dir, TeamPaths.manifest(TEAM)), '{not json');
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`team ${TEAM}`));
    } finally {
      stderr.mockRestore();
    }
    expect(fs.existsSync(markerPath())).toBe(true);
  });

  it('team-cleanup with a clear manifest keeps the team', async () => {
    writeTeam(OLD_SESSION);
    expect(prepareCoreManifest(dir, OLD_SESSION, { initialTeamNames: [TEAM], reason: 'clear' })).not.toBeNull();

    await executeSessionEndAction(
      'team-cleanup',
      { directory: dir, sessionId: OLD_SESSION } as unknown as Parameters<typeof executeSessionEndAction>[1],
    );

    expect(runtimeMocks.shutdownTeamV2).not.toHaveBeenCalled();
    expect(readConfig().leader_session_id).toBe(OLD_SESSION);
  });

  it('a /clear of a session that a takeover replaced puts its new session id on the former leaders too', async () => {
    writeTeam(SUCCESSOR_SESSION, PREVIOUS_PROCESS);
    patchConfig({ former_leaders: [{ session_id: OLD_SESSION, replaced_at: new Date().toISOString() }] });
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
    expect(readConfig().leader_session_id).toBe(SUCCESSOR_SESSION);
    expect(readConfig().former_leaders?.map((entry) => entry.session_id)).toEqual([OLD_SESSION, NEW_SESSION]);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it.skipIf(currentStrictProcessStartIdentity(process.ppid) === null)('a /clear does not take the record from a live leader of another pid', async () => {
    const otherHost: TeamLeaderProcess = { pid: process.ppid, start_identity: currentStrictProcessStartIdentity(process.ppid)!, boot_id: null, pid_namespace: null };
    writeTeam(OLD_SESSION, otherHost);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
    expect(readConfig()).toMatchObject({ leader_session_id: OLD_SESSION, leader_process: otherHost, state_revision: 1 });
  });

  it('an abandoned hand-over moves no team and keeps the marker', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear', () => true)).resolves.toEqual([]);
    expect(readConfig().leader_session_id).toBe(OLD_SESSION);
    expect(fs.existsSync(markerPath())).toBe(true);
  });

  it.skipIf(currentStrictProcessStartIdentity() === null || currentStrictProcessStartIdentity(process.ppid) === null)(
    'a leader taken over after a restart is seen alive, and a second leader cannot take the team from it',
    async () => {
      const live: TeamLeaderProcess = { pid: process.pid, start_identity: currentStrictProcessStartIdentity()!, boot_id: null, pid_namespace: null };
      const now = hostBootNow();
      writeTeam(OLD_SESSION, PREVIOUS_PROCESS);
      // The team was written before a restart of this machine; the restart leaves host_boot as it was.
      patchConfig({ host_boot: { ...now, boot_id: 'earlier-boot', boot_time: now.boot_time - 86_400 } });
      recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
      leaderMocks.process = live;

      await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
      expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, leader_process: live });
      expect(readConfig().host_boot?.boot_id).toBe('earlier-boot');
      expect(describeTeamLeader(readConfig())).toEqual({ state: 'alive', reason: 'same_process' });

      const second: TeamLeaderProcess = { pid: process.ppid, start_identity: currentStrictProcessStartIdentity(process.ppid)!, boot_id: null, pid_namespace: null };
      await expect(rebindTeamLeaderSession(TEAM, dir, NEW_SESSION, SUCCESSOR_SESSION, second)).resolves.toBe(false);
      expect(readConfig().leader_session_id).toBe(NEW_SESSION);
    },
  );
});
