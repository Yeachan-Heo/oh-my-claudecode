import { describe, expect, it } from 'vitest';
import { hostBootNow } from '../host-boot.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { describeTeamLeader, leaderProcessFromStart, leaderProcessOf, observeTeamLeader } from '../team-leader.js';
import type { TeamConfig } from '../types.js';

// Strict start identities exist on Linux, macOS and Windows; where the probe cannot read one, the identity tests have nothing to compare.
const hasIdentity = currentStrictProcessStartIdentity() !== null;

/** The same identity format with a different last field: another incarnation of the same pid. */
function otherIdentity(identity: string): string {
  return identity.replace(/:\d+$/, identity.endsWith(':1') ? ':2' : ':1');
}

describe('leaderProcessOf', () => {
  it.skipIf(!hasIdentity)('records the current process with its strict start identity', () => {
    expect(leaderProcessOf(process.pid)).toMatchObject({
      pid: process.pid,
      start_identity: currentStrictProcessStartIdentity(),
    });
  });

  it('is undefined for a pid that does not exist', () => {
    expect(leaderProcessOf(999_999_999)).toBeUndefined();
  });
});

describe('leaderProcessFromStart', () => {
  it('is undefined when the start identity is missing or malformed', () => {
    expect(leaderProcessFromStart(process.pid, null)).toBeUndefined();
    expect(leaderProcessFromStart(process.pid, 'not-an-identity')).toBeUndefined();
  });
});

describe('describeTeamLeader', () => {
  it.skipIf(!hasIdentity)('reports the current process as alive', () => {
    const config: Pick<TeamConfig, 'host_boot' | 'leader_process'> = {
      host_boot: hostBootNow(),
      leader_process: leaderProcessOf(process.pid),
    };
    expect(describeTeamLeader(config)).toEqual({ state: 'alive', reason: 'same_process' });
  });

  it.skipIf(!hasIdentity)('reports the same pid with another start identity as dead', () => {
    const current = leaderProcessOf(process.pid)!;
    const config: Pick<TeamConfig, 'host_boot' | 'leader_process'> = {
      host_boot: hostBootNow(),
      leader_process: { ...current, start_identity: otherIdentity(current.start_identity) },
    };
    expect(describeTeamLeader(config)).toEqual({ state: 'dead', reason: 'process_ended' });
  });

  it.skipIf(!hasIdentity)('keeps a live leader of this process alive when the team record names an earlier boot', () => {
    const now = hostBootNow();
    const config: Pick<TeamConfig, 'host_boot' | 'leader_process'> = {
      host_boot: { ...now, boot_id: 'earlier-boot', boot_time: now.boot_time - 86_400 },
      leader_process: leaderProcessOf(process.pid),
    };
    expect(describeTeamLeader(config)).toEqual({ state: 'alive', reason: 'same_process' });
  });

  it.skipIf(!hasIdentity)('decides a record of this process by the host read the caller passes, without probing again', () => {
    const current = leaderProcessOf(process.pid)!;
    const config: Pick<TeamConfig, 'host_boot' | 'leader_process'> = { host_boot: hostBootNow(), leader_process: current };
    expect(describeTeamLeader(config, undefined, current)).toEqual({ state: 'alive', reason: 'same_process' });
    const otherHost = { ...current, start_identity: otherIdentity(current.start_identity) };
    expect(describeTeamLeader(config, undefined, otherHost)).toEqual({ state: 'dead', reason: 'process_ended' });
  });

  it('reports a team from an earlier boot of this machine as dead, whatever the leader record', () => {
    const now = hostBootNow();
    const config: Pick<TeamConfig, 'host_boot' | 'leader_process'> = {
      host_boot: { ...now, boot_id: 'earlier-boot', boot_time: now.boot_time - 86_400 },
    };
    expect(describeTeamLeader(config)).toEqual({ state: 'dead', reason: 'previous_boot' });
  });

  it('reports a team of another machine as unknown', () => {
    const now = hostBootNow();
    const config: Pick<TeamConfig, 'host_boot' | 'leader_process'> = {
      host_boot: { ...now, machine_id: 'machine-b' },
      leader_process: { pid: process.pid, start_identity: 'linux:boot:1', boot_id: null, pid_namespace: null },
    };
    expect(describeTeamLeader(config)).toEqual({ state: 'unknown', reason: 'foreign_host' });
  });

  it('reports a team with no leader record as unknown', () => {
    expect(describeTeamLeader({ host_boot: hostBootNow() })).toEqual({ state: 'unknown', reason: 'no_record' });
    expect(observeTeamLeader({ host_boot: hostBootNow() })).toBe('unknown');
  });
});
