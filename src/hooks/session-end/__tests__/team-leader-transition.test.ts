import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getOmcRoot, resolveSessionStatePaths } from '../../../lib/worktree-paths.js';
import { hostBootNow } from '../../../team/host-boot.js';
import { rebindTeamLeaderSession } from '../../../team/monitor.js';
import type { LeaderReading } from '../../../team/team-leader.js';
import { describeTeamLeader, leaderProcessOf, readLeaderReading } from '../../../team/team-leader.js';
import { currentStrictProcessStartIdentity, PROCESS_START_PROBE_TIMEOUT_MS } from '../../../team/team-owner-epoch.js';
import type { TeamConfig, TeamLeaderProcess } from '../../../team/types.js';
import { absPath, TeamPaths } from '../../../team/state-paths.js';
import { cleanupSessionOwnedTeams, rebindSessionOwnedTeamsOnTransition } from '../index.js';
import { recordTeamLeaderTransition, teamTransitionMarkerPath } from '../team-leader-transition.js';
import { prepareCoreManifest } from '../cleanup-manifest.js';
import { executeSessionEndAction } from '../worker.js';

vi.mock('../callbacks.js', () => ({
  triggerStopCallbacks: vi.fn(async () => undefined),
}));

vi.mock('../../../notifications/index.js', () => ({
  notify: vi.fn(async () => undefined),
  teamWorkerQuiet: () => false,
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
  rebinds: [] as Array<{ team: string; from: string; to: string }>,
}));

vi.mock('../../../team/monitor.js', async () => {
  const actual = await vi.importActual<typeof import('../../../team/monitor.js')>('../../../team/monitor.js');
  return {
    ...actual,
    rebindTeamLeaderSession: async (...args: Parameters<typeof actual.rebindTeamLeaderSession>) => {
      handoverMocks.rebinds.push({ team: args[0], from: args[2], to: args[3] });
      if (handoverMocks.failRebind) throw new Error('rebind failed');
      handoverMocks.beforeRebind?.();
      return actual.rebindTeamLeaderSession(...args);
    },
  };
});

const manifestMocks = vi.hoisted(() => ({
  beforeManifestRead: null as null | (() => void),
}));

vi.mock('../../../team/team-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/team-ops.js')>();
  return {
    ...actual,
    teamReadManifest: async (...args: Parameters<typeof actual.teamReadManifest>) => {
      manifestMocks.beforeManifestRead?.();
      return actual.teamReadManifest(...args);
    },
  };
});

const leaderMocks = vi.hoisted(() => ({
  reading: null as null | (() => LeaderReading),
}));

vi.mock('../../../team/team-leader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/team-leader.js')>();
  return {
    ...actual,
    readLeaderReading: () => (leaderMocks.reading ? leaderMocks.reading() : actual.readLeaderReading()),
  };
});

vi.mock('../../../team/team-owner-epoch.js', async () => {
  const actual = await vi.importActual<typeof import('../../../team/team-owner-epoch.js')>('../../../team/team-owner-epoch.js');
  return {
    ...actual,
    currentProcessStartIdentity: (pid?: number, timeoutMs?: number) => {
      handoverMocks.probe(pid, timeoutMs);
      return actual.currentProcessStartIdentity(pid, timeoutMs);
    },
  };
});

const hostMocks = vi.hoisted(() => ({
  pid: null as null | number,
}));

vi.mock('../../../../scripts/lib/session-owner.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../scripts/lib/session-owner.mjs')>();
  return {
    ...actual,
    // Without an override the host is OMC_SESSION_OWNER_PID, so the markers do not depend on the ancestors of the test runner.
    resolveHostPid: (...args: Parameters<typeof actual.resolveHostPid>) => {
      if (hostMocks.pid !== null) return hostMocks.pid;
      const configured = Number(process.env.OMC_SESSION_OWNER_PID);
      return configured > 1 ? configured : actual.resolveHostPid(...args);
    },
  };
});

const TEAM = 'handover-team';
const INSTANCE = '11111111-1111-4111-8111-111111111111';
const OLD_SESSION = '22222222-2222-4222-8222-222222222221';
const NEW_SESSION = '22222222-2222-4222-8222-222222222222';
const SUCCESSOR_SESSION = '22222222-2222-4222-8222-222222222223';
const LEADER_A: TeamLeaderProcess = { pid: 4101, start_identity: 'linux:900001', boot_id: 'boot-a', pid_namespace: 'pidns-a' };
const LEADER_B: TeamLeaderProcess = { pid: 4202, start_identity: 'linux:900002', boot_id: 'boot-a', pid_namespace: 'pidns-a' };
// A pid that does not exist: a record of a process that ended, whatever the test machine's process table holds.
const PREVIOUS_PROCESS: TeamLeaderProcess = { pid: 2147483646, start_identity: 'linux:boot-1:2147483646', boot_id: null, pid_namespace: null };
const OWN_TEAM = 'handover-own-team';
const OWN_INSTANCE = '11111111-1111-4111-8111-111111111112';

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

// The live record of a process on this host; fails the test when its start identity cannot be read.
function liveRecord(pid: number): TeamLeaderProcess {
  const record = leaderProcessOf(pid);
  if (!record) throw new Error(`the start identity of pid ${pid} is not readable on this host`);
  return record;
}

// The pid of a child process that has exited, so no process of that pid is running.
function exitedPid(): number {
  return spawnSync(process.execPath, ['-e', '0']).pid;
}

function writeTeam(leaderSessionId: string, leaderProcess?: TeamLeaderProcess, team: string = TEAM, instanceId: string = INSTANCE): void {
  const configPath = absPath(dir, TeamPaths.config(team));
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({
    name: team,
    task: 'handover',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    created_at: new Date().toISOString(),
    tmux_session: `${team}:0`,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
    instance_id: instanceId,
    leader_session_id: leaderSessionId,
    ...(leaderProcess ? { leader_process: leaderProcess } : {}),
  }));
  const manifestPath = absPath(dir, TeamPaths.manifest(team));
  fs.writeFileSync(manifestPath, JSON.stringify({
    name: team,
    instance_id: instanceId,
    leader: { worker_id: 'leader', role: 'leader', session_id: leaderSessionId },
  }));
}

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'omc-team-leader-transition-')));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  previousOwnerPid = process.env.OMC_SESSION_OWNER_PID;
  process.env.OMC_SESSION_OWNER_PID = String(process.pid);
  runtimeMocks.shutdownTeamV2.mockClear();
  handoverMocks.rebinds.length = 0;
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
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, state_revision: 2 });
    expect(JSON.parse(fs.readFileSync(absPath(dir, TeamPaths.manifest(TEAM)), 'utf8')).leader.session_id).toBe(NEW_SESSION);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('resume moves the team the same way', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'resume');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'resume')).resolves.toEqual([TEAM]);
    expect(readConfig().leader_session_id).toBe(NEW_SESSION);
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

  it('an abandoned hand-over moves no team and keeps the marker', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear', () => true)).resolves.toEqual([]);
    expect(readConfig().leader_session_id).toBe(OLD_SESSION);
    expect(fs.existsSync(markerPath())).toBe(true);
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

  it('a /resume does not join the resumed session to the former leaders of a team that a takeover replaced', async () => {
    writeTeam(SUCCESSOR_SESSION, PREVIOUS_PROCESS);
    patchConfig({ former_leaders: [{ session_id: OLD_SESSION, replaced_at: new Date().toISOString() }] });
    recordTeamLeaderTransition(dir, OLD_SESSION, 'resume');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'resume')).resolves.toEqual([]);
    expect(readConfig().former_leaders?.map((entry) => entry.session_id)).toEqual([OLD_SESSION]);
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
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'omc-team-leader-home-')));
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

  it('a session resumed in the window of the team manifest read keeps the team: shutdown is not called', async () => {
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'omc-team-leader-home-')));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OMC_HOME', path.join(home, 'omc-home'));
    writeTeam(OLD_SESSION);
    expect(prepareCoreManifest(dir, OLD_SESSION, {})).not.toBeNull();
    const lastStart = path.join(getOmcRoot(dir), 'state', 'sessions', OLD_SESSION, 'last-start.json');
    const resumeInManifestRead = vi.fn(() => {
      fs.mkdirSync(path.dirname(lastStart), { recursive: true });
      fs.writeFileSync(lastStart, JSON.stringify({ session_id: OLD_SESSION, started_at: new Date(Date.now() + 1_000).toISOString() }));
    });
    manifestMocks.beforeManifestRead = resumeInManifestRead;
    try {
      await expect(cleanupSessionOwnedTeams(dir, OLD_SESSION)).resolves.toEqual({ attempted: [TEAM], cleaned: [], failed: [] });
    } finally {
      manifestMocks.beforeManifestRead = null;
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
    expect(resumeInManifestRead).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.shutdownTeamV2).not.toHaveBeenCalled();
    expect(readConfig().leader_session_id).toBe(OLD_SESSION);
  });
});

describe('team leader process on /clear and /resume', () => {
  afterEach(() => {
    leaderMocks.reading = null;
  });

  it.skipIf(currentStrictProcessStartIdentity(process.ppid) === null)('a hand-over held by a live leader of another pid names the team and omc team takeover on stderr', async () => {
    const otherLeader = liveRecord(process.ppid);
    writeTeam(OLD_SESSION, otherLeader);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    leaderMocks.reading = () => ({ pid: process.pid, process: liveRecord(process.pid) });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`omc team takeover ${TEAM}`));
    } finally {
      stderr.mockRestore();
    }
    expect(readConfig()).toMatchObject({ leader_session_id: OLD_SESSION, leader_process: otherLeader, state_revision: 1 });
  });

  it('a hand-over that finds another leader by then says nothing about the team', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    handoverMocks.beforeRebind = () => patchConfig({ leader_session_id: SUCCESSOR_SESSION });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      handoverMocks.beforeRebind = null;
      stderr.mockRestore();
    }
    expect(readConfig().leader_session_id).toBe(SUCCESSOR_SESSION);
  });

  it('clear records the successor leader process in the same revision as its session id', async () => {
    writeTeam(OLD_SESSION, LEADER_A);
    leaderMocks.reading = () => ({ pid: LEADER_B.pid, process: LEADER_B });
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, leader_process: LEADER_B, state_revision: 2 });
  });

  it('a hand-over whose process cannot be read removes the old leader process', async () => {
    writeTeam(OLD_SESSION, LEADER_A);
    leaderMocks.reading = () => ({ pid: LEADER_A.pid });
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    expect(readConfig().leader_session_id).toBe(NEW_SESSION);
    expect(readConfig().leader_process).toBeUndefined();
    expect(readConfig().state_revision).toBe(2);
  });

  it('a hand-over to another session replaces a recorded leader that has ended', async () => {
    writeTeam(OLD_SESSION, { ...liveRecord(process.pid), pid: exitedPid() });
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    const live = liveRecord(process.ppid);
    leaderMocks.reading = () => ({ pid: process.ppid, process: live });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, leader_process: live, state_revision: 2 });
  });

  it.skipIf(currentStrictProcessStartIdentity() === null)('a hand-over keeps a leader that still runs when the new process cannot be read', async () => {
    // The recorded process is this test process: its strict identity matches, so the record still runs and stays.
    const live: TeamLeaderProcess = { pid: process.pid, start_identity: currentStrictProcessStartIdentity()!, boot_id: null, pid_namespace: null };
    writeTeam(OLD_SESSION, live);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    leaderMocks.reading = () => ({ pid: process.pid });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, leader_process: live, state_revision: 2 });
  });

  it.skipIf(currentStrictProcessStartIdentity(process.ppid) === null)('a /clear does not take the record from a live leader of another pid', async () => {
    const otherHost: TeamLeaderProcess = { pid: process.ppid, start_identity: currentStrictProcessStartIdentity(process.ppid)!, boot_id: null, pid_namespace: null };
    writeTeam(OLD_SESSION, otherHost);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
    expect(readConfig()).toMatchObject({ leader_session_id: OLD_SESSION, leader_process: otherHost, state_revision: 1 });
  });

  it('resume with an unreadable process of the same pid keeps the recorded one', async () => {
    writeTeam(OLD_SESSION, LEADER_A);
    leaderMocks.reading = () => ({ pid: LEADER_A.pid });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, OLD_SESSION, 'resume')).resolves.toEqual([]);
    expect(readConfig()).toMatchObject({ leader_session_id: OLD_SESSION, leader_process: LEADER_A, state_revision: 1 });
  });

  it('resume of the same session replaces an incomparable recorded one', async () => {
    writeTeam(OLD_SESSION, LEADER_A);
    leaderMocks.reading = () => ({ pid: LEADER_B.pid, process: LEADER_B });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, OLD_SESSION, 'resume')).resolves.toEqual([]);
    expect(readConfig()).toMatchObject({ leader_session_id: OLD_SESSION, leader_process: LEADER_B, state_revision: 2 });
  });

  it('resume of the same session with the same process writes nothing and keeps the revision', async () => {
    writeTeam(OLD_SESSION, LEADER_A);
    const configPath = absPath(dir, TeamPaths.config(TEAM));
    const before = fs.readFileSync(configPath, 'utf8');
    leaderMocks.reading = () => ({ pid: LEADER_A.pid, process: { ...LEADER_A } });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, OLD_SESSION, 'resume')).resolves.toEqual([]);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(before);
    expect(readConfig().state_revision).toBe(1);
  });

  it('resume with an unreadable process of another pid removes an incomparable recorded one', async () => {
    writeTeam(OLD_SESSION, LEADER_A);
    leaderMocks.reading = () => ({ pid: LEADER_B.pid });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, OLD_SESSION, 'resume')).resolves.toEqual([]);
    expect(readConfig().leader_session_id).toBe(OLD_SESSION);
    expect(readConfig().leader_process).toBeUndefined();
    expect(readConfig().state_revision).toBe(2);
  });

  it.skipIf(currentStrictProcessStartIdentity() === null || currentStrictProcessStartIdentity(process.ppid) === null)('a leader taken over after a restart is seen alive, and a second leader cannot take the team from it', async () => {
    const live: TeamLeaderProcess = { pid: process.pid, start_identity: currentStrictProcessStartIdentity()!, boot_id: null, pid_namespace: null };
    const now = hostBootNow();
    writeTeam(OLD_SESSION, PREVIOUS_PROCESS);
    // The team was written before a restart of this machine; the restart leaves host_boot as it was.
    patchConfig({ host_boot: { ...now, boot_id: 'earlier-boot', boot_time: now.boot_time - 86_400 } });
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    leaderMocks.reading = () => ({ pid: process.pid, process: live });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    expect(readConfig()).toMatchObject({ leader_session_id: NEW_SESSION, leader_process: live });
    expect(readConfig().host_boot?.boot_id).toBe('earlier-boot');
    expect(describeTeamLeader(readConfig())).toEqual({ state: 'alive', reason: 'same_process' });

    const second: LeaderReading = { pid: process.ppid, process: { pid: process.ppid, start_identity: currentStrictProcessStartIdentity(process.ppid)!, boot_id: null, pid_namespace: null } };
    await expect(rebindTeamLeaderSession(TEAM, dir, NEW_SESSION, SUCCESSOR_SESSION, second)).resolves.toBe(false);
    expect(readConfig().leader_session_id).toBe(NEW_SESSION);
  });

  it('resume reads the leader process once for the hook, however many teams the session leads', async () => {
    const reading = vi.fn((): LeaderReading => ({ pid: process.pid, process: liveRecord(process.pid) }));
    leaderMocks.reading = reading;
    writeTeam(NEW_SESSION);
    writeTeam(NEW_SESSION, undefined, OWN_TEAM, OWN_INSTANCE);

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'resume')).resolves.toEqual([]);
    expect(reading).toHaveBeenCalledTimes(1);
  });

  it('resume of the same session from another live process keeps the live recorded leader', async () => {
    const recorded = liveRecord(process.pid);
    writeTeam(OLD_SESSION, recorded);
    leaderMocks.reading = () => ({ pid: process.ppid, process: liveRecord(process.ppid) });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, OLD_SESSION, 'resume')).resolves.toEqual([]);
    expect(readConfig().leader_process).toEqual(recorded);
    expect(readConfig().state_revision).toBe(1);
  });

  it('resume of the same session with an unreadable process of another pid keeps the live recorded leader', async () => {
    const recorded = liveRecord(process.pid);
    writeTeam(OLD_SESSION, recorded);
    leaderMocks.reading = () => ({ pid: process.ppid });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, OLD_SESSION, 'resume')).resolves.toEqual([]);
    expect(readConfig().leader_process).toEqual(recorded);
    expect(readConfig().state_revision).toBe(1);
  });

  it('resume of the same session replaces a dead recorded leader', async () => {
    writeTeam(OLD_SESSION, { ...liveRecord(process.pid), pid: exitedPid() });
    const live = liveRecord(process.ppid);
    leaderMocks.reading = () => ({ pid: process.ppid, process: live });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, OLD_SESSION, 'resume')).resolves.toEqual([]);
    expect(readConfig()).toMatchObject({ leader_session_id: OLD_SESSION, leader_process: live, state_revision: 2 });
  });

  it('resume refreshes the leader process of the teams the session leads when no marker is left', async () => {
    writeTeam(OLD_SESSION, LEADER_A);
    const live = liveRecord(process.ppid);
    leaderMocks.reading = () => ({ pid: process.ppid, process: live });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, OLD_SESSION, 'resume')).resolves.toEqual([]);
    expect(readConfig()).toMatchObject({ leader_session_id: OLD_SESSION, leader_process: live, state_revision: 2 });
  });

  it('resume refreshes the leader process when the marker is of the other reason and returns early', async () => {
    writeTeam(OLD_SESSION, LEADER_A);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');
    const live = liveRecord(process.ppid);
    leaderMocks.reading = () => ({ pid: process.ppid, process: live });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, OLD_SESSION, 'resume')).resolves.toEqual([]);
    expect(readConfig()).toMatchObject({ leader_process: live, state_revision: 2 });
    expect(fs.existsSync(markerPath())).toBe(true);
  });
});

describe('team leader process: pid source, liveness and hand-over order', () => {
  afterEach(() => {
    leaderMocks.reading = null;
  });

  it('resume in a project without teams does not read the leader process', async () => {
    const reading = vi.fn((): LeaderReading => ({ pid: process.pid }));
    leaderMocks.reading = reading;

    await expect(rebindSessionOwnedTeamsOnTransition(dir, OLD_SESSION, 'resume')).resolves.toEqual([]);
    expect(reading).not.toHaveBeenCalled();
  });

  it('a clear whose marker names no team to move does not read the leader process', async () => {
    const reading = vi.fn((): LeaderReading => ({ pid: process.pid }));
    leaderMocks.reading = reading;
    recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'clear')).resolves.toEqual([]);
    expect(reading).not.toHaveBeenCalled();
  });

  it('the hand-over from the marker runs before the refresh of the teams the session already leads', async () => {
    writeTeam(OLD_SESSION);
    writeTeam(NEW_SESSION, undefined, OWN_TEAM, OWN_INSTANCE);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'resume');
    leaderMocks.reading = () => ({ pid: process.pid, process: liveRecord(process.pid) });

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'resume')).resolves.toEqual([TEAM]);
    const calls = handoverMocks.rebinds;
    expect(calls[0]).toEqual({ team: TEAM, from: OLD_SESSION, to: NEW_SESSION });
    expect(calls).toContainEqual({ team: OWN_TEAM, from: NEW_SESSION, to: NEW_SESSION });
  });

  it('a resume that hands a team over and then refreshes the teams of the session reads the leader process once', async () => {
    const reading = vi.fn((): LeaderReading => ({ pid: process.pid }));
    leaderMocks.reading = reading;
    writeTeam(OLD_SESSION);
    writeTeam(NEW_SESSION, undefined, OWN_TEAM, OWN_INSTANCE);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'resume');

    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'resume')).resolves.toEqual([TEAM]);
    expect(handoverMocks.rebinds).toContainEqual({ team: OWN_TEAM, from: NEW_SESSION, to: NEW_SESSION });
    expect(reading).toHaveBeenCalledTimes(1);
  });

  it('readLeaderReading takes the leader pid from OMC_SESSION_OWNER_PID', () => {
    process.env.OMC_SESSION_OWNER_PID = String(process.pid);
    expect(readLeaderReading().pid).toBe(process.pid);
  });

  it('readLeaderReading falls back to the parent process without OMC_SESSION_OWNER_PID', () => {
    delete process.env.OMC_SESSION_OWNER_PID;
    try {
      expect(readLeaderReading().pid).toBe(process.ppid);
    } finally {
      process.env.OMC_SESSION_OWNER_PID = String(process.pid);
    }
  });

  it.skipIf(currentStrictProcessStartIdentity(process.ppid) === null)('the marker names the host pid of resolveHostPid, the same pid readLeaderReading reports', () => {
    const hostPid = process.ppid;
    expect(hostPid).not.toBe(Number(process.env.OMC_SESSION_OWNER_PID));
    leaderMocks.reading = null;
    hostMocks.pid = hostPid;
    try {
      recordTeamLeaderTransition(dir, OLD_SESSION, 'clear');

      const marker = JSON.parse(fs.readFileSync(teamTransitionMarkerPath(dir, hostPid), 'utf8')) as { host_pid: number };
      expect(marker.host_pid).toBe(hostPid);
      expect(readLeaderReading().pid).toBe(hostPid);
    } finally {
      hostMocks.pid = null;
    }
  });

  it('resume records OMC_SESSION_OWNER_PID as the leader pid', async () => {
    writeTeam(OLD_SESSION);
    process.env.OMC_SESSION_OWNER_PID = String(process.ppid);

    await expect(rebindSessionOwnedTeamsOnTransition(dir, OLD_SESSION, 'resume')).resolves.toEqual([]);
    expect(readConfig().leader_process?.pid).toBe(process.ppid);
  });
});
