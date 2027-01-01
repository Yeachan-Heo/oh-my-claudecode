import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostBootNow } from '../host-boot.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import {
  currentLeaderProcess,
  describeTeamLeader,
  leaderProcessOf,
  nextLeaderProcess,
  observeTeamLeader,
  readLeaderReading,
  type TeamLeaderReaders,
} from '../team-leader.js';
import type { TeamConfig, TeamLeaderProcess } from '../types.js';

type HostBoot = NonNullable<TeamConfig['host_boot']>;

/** When set, replaces hostProcess for the test; otherwise the real chain walk runs. */
const hostMock = vi.hoisted(() => ({ override: null as null | ((startPid: number) => unknown) }));

/** When set, replaces the strict start identity read of any pid for the test; otherwise the real probe runs. */
const identityMock = vi.hoisted(() => ({ override: null as null | ((pid?: number) => string | null) }));

vi.mock('../../../scripts/lib/session-recover.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../scripts/lib/session-recover.mjs')>();
  return {
    ...actual,
    hostProcess: (startPid: number) => (hostMock.override ? hostMock.override(startPid) : actual.hostProcess(startPid)),
  };
});

vi.mock('../team-owner-epoch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../team-owner-epoch.js')>();
  return {
    ...actual,
    currentStrictProcessStartIdentity: (pid?: number) =>
      identityMock.override ? identityMock.override(pid) : actual.currentStrictProcessStartIdentity(pid),
    currentProcessStartIdentity: (pid?: number, timeoutMs?: number) =>
      identityMock.override ? identityMock.override(pid) : actual.currentProcessStartIdentity(pid, timeoutMs),
  };
});

const NOW_BOOT: HostBoot = { machine_id: 'machine-1', hostname: 'host-1', boot_id: 'boot-a', boot_time: 1_700_000_000 };
const LEADER: TeamLeaderProcess = { pid: 4321, start_identity: 'linux:900001', boot_id: 'boot-a', pid_namespace: 'pidns-a', machine_id: 'machine-1' };
const TEAM: Pick<TeamConfig, 'host_boot' | 'leader_process'> = { host_boot: NOW_BOOT, leader_process: LEADER };

// Whether this host can read a strict start identity; the identity tests have nothing to compare where it cannot.
const hasIdentity = currentStrictProcessStartIdentity() !== null;

/** The same identity format with a different last field: another incarnation of the same pid. */
function otherIdentity(identity: string): string {
  return identity.replace(/:\d+$/, identity.endsWith(':1') ? ':2' : ':1');
}

/** Readers that agree with TEAM: same boot, same pid namespace, the leader alive with its recorded start identity. */
function readers(overrides: Partial<TeamLeaderReaders> = {}): TeamLeaderReaders {
  return {
    hostBoot: () => NOW_BOOT,
    bootId: () => 'boot-a',
    pidNamespace: () => 'pidns-a',
    processEnded: () => false,
    startIdentity: () => LEADER.start_identity,
    ...overrides,
  };
}

describe('describeTeamLeader, rules applied in order with substituted readers', () => {
  it('rule 1: a team from an earlier boot is dead when its leader record is from that boot', () => {
    const config = { host_boot: { ...NOW_BOOT, boot_id: 'boot-old' }, leader_process: { ...LEADER, boot_id: 'boot-old' } };
    expect(describeTeamLeader(config, readers())).toEqual({ state: 'dead', reason: 'previous_boot' });
  });

  it('rule 1 does not apply to a leader record from this boot: an earlier host_boot is not dead', () => {
    const config = { host_boot: { ...NOW_BOOT, boot_id: 'boot-old' }, leader_process: LEADER };
    expect(describeTeamLeader(config, readers())).toEqual({ state: 'alive', reason: 'same_process' });
  });

  it('rule 1 with a leader record without boot id: alive when the start identity matches', () => {
    const config = { host_boot: { ...NOW_BOOT, boot_id: 'boot-old' }, leader_process: { ...LEADER, boot_id: null } };
    expect(describeTeamLeader(config, readers())).toEqual({ state: 'alive', reason: 'same_process' });
  });

  it('rule 1 with a leader record without boot id: dead when the start identity differs', () => {
    const config = { host_boot: { ...NOW_BOOT, boot_id: 'boot-old' }, leader_process: { ...LEADER, boot_id: null } };
    expect(describeTeamLeader(config, readers({ startIdentity: () => 'linux:900002' }))).toEqual({ state: 'dead', reason: 'previous_boot' });
  });

  it('rule 1 with a leader record without boot id: unknown when the start identity cannot be read and the process is not proven ended', () => {
    const config = { host_boot: { ...NOW_BOOT, boot_id: 'boot-old' }, leader_process: { ...LEADER, boot_id: null } };
    expect(describeTeamLeader(config, readers({ startIdentity: () => null }))).toEqual({ state: 'unknown', reason: 'unreadable' });
  });

  it('rule 1 with a leader record without boot id: dead when the start identity cannot be read and the process is proven ended', () => {
    const config = { host_boot: { ...NOW_BOOT, boot_id: 'boot-old' }, leader_process: { ...LEADER, boot_id: null } };
    expect(describeTeamLeader(config, readers({ startIdentity: () => null, processEnded: () => true }))).toEqual({
      state: 'dead',
      reason: 'previous_boot',
    });
  });

  it('rule 1 with a leader record without boot id: the start identity is read once per call', () => {
    const config = { host_boot: { ...NOW_BOOT, boot_id: 'boot-old' }, leader_process: { ...LEADER, boot_id: null } };
    const startIdentity = vi.fn(() => LEADER.start_identity);
    expect(describeTeamLeader(config, readers({ startIdentity }))).toEqual({ state: 'alive', reason: 'same_process' });
    expect(startIdentity).toHaveBeenCalledTimes(1);
  });

  it('rule 1 with a leader record that has a boot id: unknown, not dead, when this boot id cannot be read', () => {
    const config = { host_boot: { ...NOW_BOOT, boot_id: 'boot-old' }, leader_process: LEADER };
    expect(describeTeamLeader(config, readers({ bootId: () => null }))).toEqual({ state: 'unknown', reason: 'unreadable' });
  });

  it('rule 1 comes before rule 2: an earlier boot without a leader record is dead too', () => {
    const config = { host_boot: { ...NOW_BOOT, boot_id: 'boot-old' } };
    expect(describeTeamLeader(config, readers())).toEqual({ state: 'dead', reason: 'previous_boot' });
  });

  it('rule 2: no leader record is unknown', () => {
    expect(describeTeamLeader({ host_boot: NOW_BOOT }, readers())).toEqual({ state: 'unknown', reason: 'no_record' });
  });

  it('rule 3: a known boot id that differs from this boot is unknown, not dead', () => {
    const config = { host_boot: NOW_BOOT, leader_process: { ...LEADER, boot_id: 'boot-b' } };
    expect(describeTeamLeader(config, readers())).toEqual({ state: 'unknown', reason: 'foreign_host' });
  });

  it('rule 3 with a leader record that has a boot id: unknown, not judged by its end, when this boot id cannot be read', () => {
    expect(describeTeamLeader(TEAM, readers({ bootId: () => null, processEnded: () => true }))).toEqual({
      state: 'unknown',
      reason: 'unreadable',
    });
  });

  it('rule 3 is skipped when the record has no boot id', () => {
    const config = { host_boot: NOW_BOOT, leader_process: { ...LEADER, boot_id: null } };
    expect(describeTeamLeader(config, readers({ startIdentity: () => null, processEnded: () => true }))).toEqual({
      state: 'dead',
      reason: 'process_ended',
    });
  });

  it('rule 4: a pid from another pid namespace is unknown, not dead', () => {
    const config = { host_boot: NOW_BOOT, leader_process: { ...LEADER, pid_namespace: 'pidns-b' } };
    expect(describeTeamLeader(config, readers())).toEqual({ state: 'unknown', reason: 'foreign_host' });
  });

  it('host: a team whose record names another machine is unknown, whatever its leader says', () => {
    const config = { host_boot: { ...NOW_BOOT, machine_id: 'machine-b' }, leader_process: LEADER };
    expect(describeTeamLeader(config, readers())).toEqual({ state: 'unknown', reason: 'foreign_host' });
  });

  it('machine id: a leader record from another machine is unknown before rule 1 and before the process end', () => {
    const config = { host_boot: { ...NOW_BOOT, boot_id: 'boot-old' }, leader_process: { ...LEADER, machine_id: 'machine-2' } };
    expect(describeTeamLeader(config, readers({ processEnded: () => true }))).toEqual({ state: 'unknown', reason: 'foreign_host' });
  });

  it('machine id: a leader record from another machine is unknown when its pid does not exist', () => {
    const config = { host_boot: NOW_BOOT, leader_process: { ...LEADER, machine_id: 'machine-2' } };
    expect(describeTeamLeader(config, readers({ processEnded: () => true }))).toEqual({ state: 'unknown', reason: 'foreign_host' });
  });

  it('machine id: a record with neither a machine id nor a boot id is unknown when its process has ended, not dead', () => {
    const config = { host_boot: NOW_BOOT, leader_process: { ...LEADER, machine_id: null, boot_id: null } };
    expect(describeTeamLeader(config, readers({ startIdentity: () => null, processEnded: () => true }))).toEqual({
      state: 'unknown',
      reason: 'unreadable',
    });
  });

  it('machine id: a record without a machine id is judged by its boot id, which names this machine', () => {
    const config = { host_boot: NOW_BOOT, leader_process: { ...LEADER, machine_id: null } };
    expect(describeTeamLeader(config, readers({ startIdentity: () => null, processEnded: () => true }))).toEqual({
      state: 'dead',
      reason: 'process_ended',
    });
  });

  it('machine id: the same machine id is judged as usual', () => {
    expect(describeTeamLeader(TEAM, readers({ startIdentity: () => null, processEnded: () => true }))).toEqual({
      state: 'dead',
      reason: 'process_ended',
    });
  });

  it('machine id: a record without one, or with null, is not compared on it', () => {
    const legacy: TeamLeaderProcess = { pid: LEADER.pid, start_identity: LEADER.start_identity, boot_id: 'boot-a', pid_namespace: 'pidns-a' };
    expect(describeTeamLeader({ host_boot: NOW_BOOT, leader_process: legacy }, readers())).toEqual({ state: 'alive', reason: 'same_process' });
    expect(describeTeamLeader({ host_boot: NOW_BOOT, leader_process: { ...LEADER, machine_id: null } }, readers())).toEqual({
      state: 'alive',
      reason: 'same_process',
    });
  });

  it('rule 5: an ended process is dead, even when its start identity cannot be read', () => {
    expect(describeTeamLeader(TEAM, readers({ startIdentity: () => null, processEnded: () => true }))).toEqual({
      state: 'dead',
      reason: 'process_ended',
    });
  });

  it('rule 6: the same start identity is alive', () => {
    expect(describeTeamLeader(TEAM, readers())).toEqual({ state: 'alive', reason: 'same_process' });
  });

  it('rule 6: the start identity of the leader is read once per call', () => {
    const startIdentity = vi.fn(() => LEADER.start_identity);
    expect(describeTeamLeader(TEAM, readers({ startIdentity }))).toEqual({ state: 'alive', reason: 'same_process' });
    expect(startIdentity).toHaveBeenCalledTimes(1);
  });

  it('rule 7: a start identity that cannot be read is unknown', () => {
    expect(describeTeamLeader(TEAM, readers({ startIdentity: () => null }))).toEqual({ state: 'unknown', reason: 'unreadable' });
  });

  it('rule 7: a start identity that differs without a death proof is unknown, not dead', () => {
    expect(describeTeamLeader(TEAM, readers({ startIdentity: () => 'linux:900002' }))).toEqual({ state: 'unknown', reason: 'unreadable' });
  });

  it('observeTeamLeader returns the state only', () => {
    expect(observeTeamLeader(TEAM, readers())).toBe('alive');
    expect(observeTeamLeader(TEAM, readers({ startIdentity: () => null, processEnded: () => true }))).toBe('dead');
  });
});

describe('describeTeamLeader against the live process', () => {
  it.skipIf(process.platform !== 'linux')('the current process is alive', () => {
    const self = leaderProcessOf(process.pid);
    expect(self).toBeDefined();
    expect(describeTeamLeader({ leader_process: self })).toEqual({ state: 'alive', reason: 'same_process' });
  });

  it.skipIf(process.platform !== 'linux')('the same pid with another start identity is dead', () => {
    const self = leaderProcessOf(process.pid);
    expect(self).toBeDefined();
    const reused = { ...self!, start_identity: otherIdentity(self!.start_identity) };
    expect(describeTeamLeader({ leader_process: reused })).toEqual({ state: 'dead', reason: 'process_ended' });
  });

  it.skipIf(!hasIdentity)('keeps a live leader of this process alive when the team record names an earlier boot', () => {
    const now = hostBootNow();
    const config: Pick<TeamConfig, 'host_boot' | 'leader_process'> = {
      host_boot: { ...now, boot_id: 'earlier-boot', boot_time: now.boot_time - 86_400 },
      leader_process: leaderProcessOf(process.pid),
    };
    expect(describeTeamLeader(config)).toEqual({ state: 'alive', reason: 'same_process' });
  });
});

describe('leaderProcessOf', () => {
  it('returns undefined for a pid that is not a process, without throwing', () => {
    expect(leaderProcessOf(2147483646)).toBeUndefined();
  });

  it.skipIf(!hasIdentity)('records the current process with its strict start identity', () => {
    expect(leaderProcessOf(process.pid)).toMatchObject({ pid: process.pid, start_identity: currentStrictProcessStartIdentity() });
  });

  describe('a start identity that is missing or malformed', () => {
    afterEach(() => {
      identityMock.override = null;
    });

    it('gives undefined for a null identity', () => {
      identityMock.override = () => null;
      expect(leaderProcessOf(process.pid)).toBeUndefined();
    });

    it('gives undefined for an identity that is not in the strict format', () => {
      identityMock.override = () => 'not-an-identity';
      expect(leaderProcessOf(process.pid)).toBeUndefined();
    });
  });

  it.skipIf(process.platform !== 'linux')('records the machine id that host-boot records for this host', () => {
    expect(leaderProcessOf(process.pid)?.machine_id).toBe(hostBootNow().machine_id);
  });
});

describe('the start identity read by the default readers', () => {
  afterEach(() => {
    identityMock.override = null;
  });

  it('is not read for a pid that has ended, so the leader is not judged alive by it', () => {
    // spawnSync waits for the child to exit, so its pid has ended when it returns.
    const endedPid = spawnSync(process.execPath, ['-e', '']).pid;
    const probe = vi.fn(() => LEADER.start_identity);
    identityMock.override = probe;
    const now = hostBootNow();
    const config = {
      host_boot: now,
      leader_process: {
        pid: endedPid,
        start_identity: LEADER.start_identity,
        boot_id: null,
        pid_namespace: null,
        machine_id: now.machine_id,
      },
    };
    expect(describeTeamLeader(config).state).not.toBe('alive');
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('readLeaderReading', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads the host pid from OMC_SESSION_OWNER_PID when it is a pid above 1', () => {
    vi.stubEnv('OMC_SESSION_OWNER_PID', String(process.pid));
    expect(readLeaderReading().pid).toBe(process.pid);
  });

  it.each(['', '1', 'x'])('falls back to the parent pid for OMC_SESSION_OWNER_PID=%j', (value) => {
    vi.stubEnv('OMC_SESSION_OWNER_PID', value);
    expect(readLeaderReading().pid).toBe(process.ppid);
  });

  it.skipIf(process.platform !== 'linux')('records the process of the host pid when its start identity is readable', () => {
    vi.stubEnv('OMC_SESSION_OWNER_PID', String(process.pid));
    expect(readLeaderReading().process?.pid).toBe(process.pid);
  });
});

describe('currentLeaderProcess', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    hostMock.override = null;
  });

  it('without a valid OMC_SESSION_OWNER_PID, searches the ancestors from the parent pid', () => {
    vi.stubEnv('OMC_SESSION_OWNER_PID', '');
    const searched: number[] = [];
    hostMock.override = (startPid) => {
      searched.push(startPid);
      return null;
    };
    expect(currentLeaderProcess()).toBeUndefined();
    expect(searched).toEqual([process.ppid]);
  });

  it.skipIf(process.platform !== 'linux')('with no claude host among the ancestors, gives undefined and not the parent shell', () => {
    vi.stubEnv('OMC_SESSION_OWNER_PID', '');
    hostMock.override = () => null;
    expect(leaderProcessOf(process.ppid)).toBeDefined();
    expect(currentLeaderProcess()).toBeUndefined();
  });

  it('when the ancestor chain cannot be read, gives undefined', () => {
    vi.stubEnv('OMC_SESSION_OWNER_PID', '');
    hostMock.override = () => {
      throw new Error('process chain broken');
    };
    expect(currentLeaderProcess()).toBeUndefined();
  });

  it.each(['', '1', 'x'])('an invalid OMC_SESSION_OWNER_PID=%j is not used, the ancestors are searched', (value) => {
    vi.stubEnv('OMC_SESSION_OWNER_PID', value);
    hostMock.override = () => null;
    expect(currentLeaderProcess()).toBeUndefined();
  });

  it.skipIf(process.platform !== 'linux')('an inherited valid OMC_SESSION_OWNER_PID is used when no claude host is among the ancestors', () => {
    vi.stubEnv('OMC_SESSION_OWNER_PID', String(process.pid));
    hostMock.override = () => null;
    expect(currentLeaderProcess()?.pid).toBe(process.pid);
  });

  it.skipIf(process.platform !== 'linux')('the claude host among the ancestors wins over an inherited OMC_SESSION_OWNER_PID', () => {
    vi.stubEnv('OMC_SESSION_OWNER_PID', String(process.pid));
    hostMock.override = () => ({ pid: process.ppid, start: 'Tue Dec 22 09:00:00 2026' });
    expect(currentLeaderProcess()?.pid).toBe(process.ppid);
  });

  it.skipIf(process.platform !== 'linux')('an inherited valid OMC_SESSION_OWNER_PID is used when the ancestor chain cannot be read', () => {
    vi.stubEnv('OMC_SESSION_OWNER_PID', String(process.pid));
    hostMock.override = () => {
      throw new Error('process chain broken');
    };
    expect(currentLeaderProcess()?.pid).toBe(process.pid);
  });

  it.skipIf(process.platform !== 'linux')('the claude host found among the ancestors is recorded by its pid', () => {
    vi.stubEnv('OMC_SESSION_OWNER_PID', '');
    hostMock.override = () => ({ pid: process.pid, start: 'Tue Dec 22 09:00:00 2026' });
    expect(currentLeaderProcess()?.pid).toBe(process.pid);
  });

  it('a host pid whose start identity cannot be read gives undefined', () => {
    vi.stubEnv('OMC_SESSION_OWNER_PID', '');
    hostMock.override = () => ({ pid: 2147483646, start: 'Tue Dec 22 09:00:00 2026' });
    expect(currentLeaderProcess()).toBeUndefined();
  });
});

describe('nextLeaderProcess', () => {
  const OTHER: TeamLeaderProcess = { ...LEADER, pid: 777, start_identity: 'linux:800002' };

  it('a readable process is recorded as it is after a hand-over to another session', () => {
    expect(nextLeaderProcess(TEAM, { pid: OTHER.pid, process: OTHER }, false, readers())).toBe(OTHER);
  });

  it('a readable process with the recorded pid replaces the record of the same session', () => {
    const reused = { ...LEADER, start_identity: 'linux:800003' };
    expect(nextLeaderProcess(TEAM, { pid: LEADER.pid, process: reused }, true, readers())).toBe(reused);
  });

  it('a readable process of another pid replaces a dead record of the same session', () => {
    expect(nextLeaderProcess(TEAM, { pid: OTHER.pid, process: OTHER }, true, readers({ startIdentity: () => null, processEnded: () => true }))).toBe(
      OTHER,
    );
  });

  it('a readable process of another pid replaces an unknown record of the same session', () => {
    expect(nextLeaderProcess(TEAM, { pid: OTHER.pid, process: OTHER }, true, readers({ startIdentity: () => null }))).toBe(OTHER);
  });

  it('a resume of the same session keeps a live record when the readable process has another pid', () => {
    expect(nextLeaderProcess(TEAM, { pid: OTHER.pid, process: OTHER }, true, readers())).toBe(LEADER);
  });

  it('a hand-over to another session with an unreadable process clears the old record', () => {
    expect(nextLeaderProcess(TEAM, { pid: LEADER.pid }, false, readers())).toBeUndefined();
  });

  it('a resume of the same session keeps the old record when the unreadable pid is the same', () => {
    expect(nextLeaderProcess(TEAM, { pid: LEADER.pid }, true, readers())).toBe(LEADER);
  });

  it('a resume of the same session keeps a live record when the unreadable pid is another one', () => {
    expect(nextLeaderProcess(TEAM, { pid: 99 }, true, readers())).toBe(LEADER);
  });

  it('a resume of the same session clears a dead record when the unreadable pid is another one', () => {
    expect(nextLeaderProcess(TEAM, { pid: 99 }, true, readers({ startIdentity: () => null, processEnded: () => true }))).toBeUndefined();
  });

  it('a resume of the same session clears an unknown record when the unreadable pid is another one', () => {
    expect(nextLeaderProcess(TEAM, { pid: 99 }, true, readers({ startIdentity: () => null }))).toBeUndefined();
  });

  it('a resume of the same session with no recorded leader takes the reading as it is', () => {
    expect(nextLeaderProcess({ host_boot: NOW_BOOT }, { pid: 99 }, true, readers())).toBeUndefined();
    expect(nextLeaderProcess({ host_boot: NOW_BOOT }, { pid: OTHER.pid, process: OTHER }, true, readers())).toBe(OTHER);
  });
});
