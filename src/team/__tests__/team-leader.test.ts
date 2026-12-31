import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostBootNow } from '../host-boot.js';
import {
  describeTeamLeader,
  leaderProcessOf,
  nextLeaderProcess,
  observeTeamLeader,
  readLeaderReading,
  type TeamLeaderReaders,
} from '../team-leader.js';
import type { TeamConfig, TeamLeaderProcess } from '../types.js';

type HostBoot = NonNullable<TeamConfig['host_boot']>;

const NOW_BOOT: HostBoot = { machine_id: 'machine-1', hostname: 'host-1', boot_id: 'boot-a', boot_time: 1_700_000_000 };
const LEADER: TeamLeaderProcess = { pid: 4321, start_identity: 'linux:900001', boot_id: 'boot-a', pid_namespace: 'pidns-a', machine_id: 'machine-1' };
const TEAM: Pick<TeamConfig, 'host_boot' | 'leader_process'> = { host_boot: NOW_BOOT, leader_process: LEADER };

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

  it('rule 1: a leader record of an earlier boot stays dead even when its pid still has the recorded start identity', () => {
    const config = { host_boot: { ...NOW_BOOT, boot_id: 'boot-old' }, leader_process: { ...LEADER, boot_id: 'boot-old' } };
    expect(describeTeamLeader(config, readers())).toEqual({ state: 'dead', reason: 'previous_boot' });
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

  it('rule 3 is skipped when the record has no boot id', () => {
    const config = { host_boot: NOW_BOOT, leader_process: { ...LEADER, boot_id: null } };
    expect(describeTeamLeader(config, readers({ processEnded: () => true }))).toEqual({ state: 'dead', reason: 'process_ended' });
  });

  it('rule 4: a pid from another pid namespace is unknown, not dead', () => {
    const config = { host_boot: NOW_BOOT, leader_process: { ...LEADER, pid_namespace: 'pidns-b' } };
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

  it('machine id: the same machine id is judged as usual', () => {
    expect(describeTeamLeader(TEAM, readers({ processEnded: () => true }))).toEqual({ state: 'dead', reason: 'process_ended' });
  });

  it('machine id: a record without one, or with null, is not compared on it', () => {
    const legacy: TeamLeaderProcess = { pid: LEADER.pid, start_identity: LEADER.start_identity, boot_id: 'boot-a', pid_namespace: 'pidns-a' };
    expect(describeTeamLeader({ host_boot: NOW_BOOT, leader_process: legacy }, readers())).toEqual({ state: 'alive', reason: 'same_process' });
    expect(describeTeamLeader({ host_boot: NOW_BOOT, leader_process: { ...LEADER, machine_id: null } }, readers())).toEqual({
      state: 'alive',
      reason: 'same_process',
    });
  });

  it('rule 5: an ended process is dead, even when the start identity read would match', () => {
    expect(describeTeamLeader(TEAM, readers({ processEnded: () => true }))).toEqual({ state: 'dead', reason: 'process_ended' });
  });

  it('rule 6: the same start identity is alive', () => {
    expect(describeTeamLeader(TEAM, readers())).toEqual({ state: 'alive', reason: 'same_process' });
  });

  it('rule 7: a start identity that cannot be read is unknown', () => {
    expect(describeTeamLeader(TEAM, readers({ startIdentity: () => null }))).toEqual({ state: 'unknown', reason: 'unreadable' });
  });

  it('rule 7: a start identity that differs without a death proof is unknown, not dead', () => {
    expect(describeTeamLeader(TEAM, readers({ startIdentity: () => 'linux:900002' }))).toEqual({ state: 'unknown', reason: 'unreadable' });
  });

  it('observeTeamLeader returns the state only', () => {
    expect(observeTeamLeader(TEAM, readers())).toBe('alive');
    expect(observeTeamLeader(TEAM, readers({ processEnded: () => true }))).toBe('dead');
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
    const reused = { ...self!, start_identity: 'linux:1' };
    expect(describeTeamLeader({ leader_process: reused })).toEqual({ state: 'dead', reason: 'process_ended' });
  });
});

describe('leaderProcessOf', () => {
  it('returns undefined for a pid that is not a process, without throwing', () => {
    expect(leaderProcessOf(2147483646)).toBeUndefined();
  });

  it.skipIf(process.platform !== 'linux')('records the machine id that host-boot records for this host', () => {
    expect(leaderProcessOf(process.pid)?.machine_id).toBe(hostBootNow().machine_id);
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
    expect(nextLeaderProcess(TEAM, { pid: OTHER.pid, process: OTHER }, true, readers({ processEnded: () => true }))).toBe(OTHER);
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
    expect(nextLeaderProcess(TEAM, { pid: 99 }, true, readers({ processEnded: () => true }))).toBeUndefined();
  });

  it('a resume of the same session clears an unknown record when the unreadable pid is another one', () => {
    expect(nextLeaderProcess(TEAM, { pid: 99 }, true, readers({ startIdentity: () => null }))).toBeUndefined();
  });

  it('a resume of the same session with no recorded leader takes the reading as it is', () => {
    expect(nextLeaderProcess({ host_boot: NOW_BOOT }, { pid: 99 }, true, readers())).toBeUndefined();
    expect(nextLeaderProcess({ host_boot: NOW_BOOT }, { pid: OTHER.pid, process: OTHER }, true, readers())).toBe(OTHER);
  });
});
