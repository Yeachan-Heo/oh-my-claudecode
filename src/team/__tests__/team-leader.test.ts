import { describe, expect, it } from 'vitest';
import {
  describeTeamLeader,
  leaderProcessOf,
  nextLeaderProcess,
  observeTeamLeader,
  type TeamLeaderReaders,
} from '../team-leader.js';
import type { TeamConfig, TeamLeaderProcess } from '../types.js';

type HostBoot = NonNullable<TeamConfig['host_boot']>;

const NOW_BOOT: HostBoot = { machine_id: 'machine-1', hostname: 'host-1', boot_id: 'boot-a', boot_time: 1_700_000_000 };
const LEADER: TeamLeaderProcess = { pid: 4321, start_identity: 'linux:900001', boot_id: 'boot-a', pid_namespace: 'pidns-a' };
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
  it('rule 1: a team from an earlier boot is dead, even when the leader record matches', () => {
    const config = { host_boot: { ...NOW_BOOT, boot_id: 'boot-old' }, leader_process: LEADER };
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
});

describe('nextLeaderProcess', () => {
  const OTHER: TeamLeaderProcess = { ...LEADER, pid: 777, start_identity: 'linux:800002' };

  it('a readable process is recorded as it is', () => {
    expect(nextLeaderProcess(LEADER, { pid: OTHER.pid, process: OTHER }, false)).toBe(OTHER);
    expect(nextLeaderProcess(LEADER, { pid: OTHER.pid, process: OTHER }, true)).toBe(OTHER);
  });

  it('a hand-over to another session with an unreadable process clears the old record', () => {
    expect(nextLeaderProcess(LEADER, { pid: LEADER.pid }, false)).toBeUndefined();
    expect(nextLeaderProcess(LEADER, {}, false)).toBeUndefined();
  });

  it('a resume of the same session keeps the old record when the unreadable pid is the same', () => {
    expect(nextLeaderProcess(LEADER, { pid: LEADER.pid }, true)).toBe(LEADER);
  });

  it('a resume of the same session clears the old record when the unreadable pid is another one', () => {
    expect(nextLeaderProcess(LEADER, { pid: 99 }, true)).toBeUndefined();
  });

  it('a resume of the same session clears the old record when the pid is unknown', () => {
    expect(nextLeaderProcess(LEADER, {}, true)).toBeUndefined();
  });
});
