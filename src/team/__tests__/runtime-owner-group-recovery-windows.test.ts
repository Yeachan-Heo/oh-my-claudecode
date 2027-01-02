import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { requestOwnerShutdown } from '../runtime-owner-shutdown.js';
import { WINDOWS_AGENT_ROW } from '../git-agents.js';
import {
  inspectServiceOwnerGroup, isServiceOwnerGroupConfirmedStopped, terminateServiceOwnerProcessGroup, windowsOwnerTreeTerminationScript,
} from '../runtime-owner-process-tree.js';
import { readWindowsOwnerTree } from '../runtime-owner-process-tree-windows.js';
import { createTeamInstanceBinding } from '../team-instance.js';
import { publishOwnerEpoch } from '../team-owner-epoch.js';
import {
  INSTANCE_ID,
  TEAM,
  installFakeWindowsPowerShell,
  installOwnerGroupEnvironmentHooks,
  mkdtempSync,
  seedServiceTeam,
  useOwnerGroupResources,
  writeOwnerIntoConfig,
} from './helpers/runtime-owner-group-fixture.js';

installOwnerGroupEnvironmentHooks();

describe('Windows owner tree classification and recovery', () => {
  const { dirs } = useOwnerGroupResources();

  it('classifies a positively dead owner as stopped on mocked win32 without process-group data', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const realWin32 = process.platform === 'win32';
    const restorePowerShell = realWin32
      ? () => undefined
      : installFakeWindowsPowerShell('1|0|1|1|System|\n');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      expect(isServiceOwnerGroupConfirmedStopped(2_147_483_647, 'win32:999999')).toBe(true);
    } finally {
      restorePowerShell();
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'cannot tell whether a child left with the PID of a gone Windows owner is its own',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|1|System|',
        '2147483646|2147483647|2000|2000|git.exe|git status',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000')).toEqual({
          status: 'unknown', pids: [2_147_483_646],
        });
        expect(isServiceOwnerGroupConfirmedStopped(2_147_483_647, 'win32:1000', 'win32:1000')).toBe(false);
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails closed when a mocked Windows owner descendant cannot be read',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|1|System|',
        '2147483646|2147483647|||git.exe|git status',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000')).toEqual({
          status: 'unknown', pids: [2_147_483_646],
        });
        expect(isServiceOwnerGroupConfirmedStopped(2_147_483_647, 'win32:1000', 'win32:1000')).toBe(false);
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'ignores children of the process that reused a Windows owner PID but not older ones',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|1|System|',
        '2147483647|1|5000|5000|new-owner.exe|',
        '2147483646|2147483647|2000|2000|git.exe|old child',
        '2147483645|2147483647|6000|6000|newchild.exe|new child',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000')).toEqual({
          status: 'unknown', pids: [2_147_483_646],
        });
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32').each([
    ['a live owner', ['2147483647|1|1000|1000|owner.exe|'], '3000', true],
    ['an owner that has ended', [], '3000', true],
    ['a live owner, but not another process that got its PID', ['2147483647|1|1000|1000|owner.exe|'], '9000', false],
    ['an owner that has ended, but not another process that got its PID', [], '9000', false],
  ] as const)('keeps a verified Windows helper whose Git parent exited, with its own child, for %s', (_name, owner, startTicks, isHelper) => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const restorePowerShell = installFakeWindowsPowerShell([
      '1|0|1|1|System|',
      ...owner,
      `2147483645|2147483646|${startTicks}|${startTicks}|node.exe|node helper.js`,
      '2147483644|2147483645|9500|9500|git.exe|git update-ref',
    ].join('\n') + '\n');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const verified = new Set(['2147483646:2000', '2147483645:3000']);
      const tree = readWindowsOwnerTree(2_147_483_647, '1000', ['C:\\repo'], verified);
      const pids = 'members' in tree ? tree.members.map((member) => member.pid).sort() : [];
      expect(pids).toEqual(isHelper ? [2_147_483_644, 2_147_483_645] : []);
      expect(tree.status).toBe(isHelper || owner.length > 0 ? 'ours-running' : 'stopped');
    } finally {
      restorePowerShell();
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });

  it.skipIf(process.platform === 'win32').each([
    ['cannot tell whether a verified Windows helper is gone while its start time cannot be read, for a live owner', true, '2147483645', 'unknown'],
    ['cannot tell whether a verified Windows helper is gone while its start time cannot be read, for an owner that has ended', false, '2147483645', 'unknown'],
    ['ignores an unreadable Windows process that was never verified, for a live owner', true, '2147483643', 'ours-running'],
    ['ignores an unreadable Windows process that was never verified, for an owner that has ended', false, '2147483643', 'stopped'],
  ] as const)('%s', (_name, isOwnerAlive, unreadablePid, status) => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const restorePowerShell = installFakeWindowsPowerShell([
      '1|0|1|1|System|',
      ...(isOwnerAlive ? ['2147483647|1|1000|1000|owner.exe|'] : []),
      `${unreadablePid}|2147483646|||node.exe|node helper.js`,
    ].join('\n') + '\n');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const tree = readWindowsOwnerTree(2_147_483_647, '1000', ['C:\\repo'], new Set(['2147483646:2000', '2147483645:3000']));
      expect(tree.status).toBe(status);
      if (tree.status === 'unknown') expect(tree.pids).toContain(2_147_483_645);
    } finally {
      restorePowerShell();
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'does not report a Windows owner tree as terminated while a helper of it is listed without a readable start time',
    async () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|1|System|',
        '2147483647|1|1000|1000|owner.exe|',
        '2147483646|2147483647|2000|2000|git.exe|git status',
        '2147483645|2147483646|3000|3000|node.exe|node helper.js',
      ].join('\n') + '\n', { afterTermination: '1|0|1|1|System|\n2147483645|2147483646|||node.exe|node helper.js\n', expectedTargetCount: 3 });
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        await expect(terminateServiceOwnerProcessGroup(2_147_483_647, 'win32:1000', 'win32:1000', 10_000))
          .resolves.toBe('unknown');
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'includes creation-bound Windows descendants while the owner is alive',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|1|System|',
        '2147483647|1|1000|1000|owner.exe|',
        '2147483646|2147483647|2000|2000|git.exe|git status',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000')).toEqual({
          status: 'ours-running', pids: [2_147_483_646, 2_147_483_647], leaderAlive: true,
        });
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32') (
    'refuses to report stopped when a team-tied Windows hook grandchild outlives its parent',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|1|System|',
        '2147483640|2147483641|2000|2000|sh.exe|sh -c hook C:\\team-repo\\.git\\hooks\\post-checkout',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'])).toEqual({
          status: 'unknown', pids: [2_147_483_640],
        });
        expect(isServiceOwnerGroupConfirmedStopped(
          2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'],
        )).toBe(false);
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32') (
    'refuses to report stopped when a team-tied Windows orphan parent PID was replaced by a newer process',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|1|System|',
        '2147483641|1|3000|3000|git.exe|reused parent',
        '2147483640|2147483641|2000|2000|sh.exe|sh -c hook C:\\team-repo\\.git\\hooks\\post-checkout',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'])).toEqual({
          status: 'unknown', pids: [2_147_483_640],
        });
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32').each([
    ['holds cleanup for a team-tied orphan', ['2147483640|2147483641|7000|7000|sh.exe|sh -c hook C:\\team-repo\\.git\\hooks\\post-checkout'], true],
    ['ignores the new process\'s own team-tied descendants', [
      '2147483641|2147483647|6000|6000|git.exe|git -C C:\\team-repo status',
      '2147483640|2147483641|7000|7000|sh.exe|sh -c hook C:\\team-repo\\.git\\hooks\\post-checkout',
    ], false],
    ['ignores an orphan that names no team path', ['2147483640|2147483641|7000|7000|sh.exe|sh -c hook'], false],
  ] as const)('after another process got the Windows owner PID, %s that started later', (_name, rows, held) => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const restorePowerShell = installFakeWindowsPowerShell([
      '1|0|1|1|System|',
      '2147483647|1|5000|5000|new-owner.exe|',
      ...rows,
    ].join('\n') + '\n');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'])).toEqual(
        held ? { status: 'unknown', pids: [2_147_483_640] } : { status: 'stopped' },
      );
    } finally {
      restorePowerShell();
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });

  const OWNER_GIT = '2147483646|2147483647|2000|2000|git.exe|git merge';
  const HOOK = '2147483645|2147483646|3000|3000|sh.exe|sh .git/hooks/post-merge';
  const shutdownBelow = (parent: number): string => `${process.pid}|${parent}|4000|4000|node.exe|node omc team shutdown`;

  it.skipIf(process.platform === 'win32').each([
    ['waits for the Git process and hook of the owner that run the shutdown', [OWNER_GIT, HOOK, shutdownBelow(2_147_483_645)], [2_147_483_646]],
    ['waits for them while the start time of that Git process cannot be read',
      ['2147483646|2147483647|||git.exe|git merge', HOOK, shutdownBelow(2_147_483_645)], [2_147_483_646]],
    ['waits for them after another process got the PID of the owner',
      ['2147483647|1|5000|5000|other.exe|', OWNER_GIT, HOOK, shutdownBelow(2_147_483_645)], [2_147_483_646]],
    ['waits for a program of the owner whose Git process runs the shutdown',
      ['2147483644|2147483647|1500|1500|cmd.exe|cmd /c git merge', '2147483646|2147483644|2000|2000|git.exe|git merge', HOOK, shutdownBelow(2_147_483_645)], [2_147_483_644]],
    ['goes on when a terminal that the owner started runs the shutdown',
      ['2147483646|2147483647|2000|2000|psmux.exe|psmux server', '2147483645|2147483646|3000|3000|pwsh.exe|pwsh', shutdownBelow(2_147_483_645)], null],
    ['goes on when the owner itself had started the shutdown', [shutdownBelow(2_147_483_647)], null],
    ['goes on when a Git process that is not of the owner runs the shutdown',
      ['2147483643|1|500|500|pwsh.exe|pwsh', '2147483646|2147483643|2000|2000|git.exe|git -C C:\\team-repo stop', shutdownBelow(2_147_483_646)], null],
    ['goes on when a shell with the team path, whose parent has exited, runs the shutdown',
      ['2147483645|2147483643|3000|3000|sh.exe|sh -c "cd C:\\team-repo && omc team shutdown"', shutdownBelow(2_147_483_645)], null],
    ['waits for an orphan with a team path whose start time cannot be read',
      ['2147483640|2147483641|||sh.exe|sh -c hook C:\\team-repo\\.git\\hooks\\post-checkout'], [2_147_483_640]],
    ['waits for it also when a process newer than the owner has the PID of its parent',
      ['2147483641|1|3000|3000|other.exe|', '2147483640|2147483641|||sh.exe|sh -c hook C:\\team-repo\\.git\\hooks\\post-checkout'], [2_147_483_640]],
    ['goes on with an unreadable process with a team path whose parent is older than the owner',
      ['2147483641|1|500|500|explorer.exe|', '2147483640|2147483641|||code.exe|code C:\\team-repo'], null],
    ['goes on with a GnuPG agent with its home in a team path',
      ['2147483640|2147483641|3000|3000|gpg-agent.exe|"C:\\Program Files\\Git\\usr\\bin\\gpg-agent.exe" --homedir C:\\team-repo\\.gnupg --daemon'], null],
    ['goes on with one whose start time cannot be read',
      ['2147483640|2147483641|||GPG-Agent.exe|gpg-agent --homedir C:\\team-repo\\.gnupg --daemon'], null],
    ['goes on with the file monitor of Git', [
      '2147483640|2147483641|3000|3000|git.exe|"C:\\Program Files\\Git\\mingw64\\bin\\git.exe" fsmonitor--daemon run --detach C:\\team-repo',
      '2147483639|2147483641|3000|3000|git.exe|C:\\Program Files\\Git\\mingw64\\bin\\git.exe fsmonitor--daemon run --detach C:\\team-repo'], null],
    ['goes on with the credential cache of Git', [
      '2147483640|2147483641|3000|3000|git.exe|git credential-cache--daemon C:\\team-repo\\.cache\\socket',
      '2147483639|2147483641|3000|3000|git-credential-cache--daemon.exe|git-credential-cache--daemon C:\\team-repo\\.cache\\socket'], null],
    ['waits for a hook beside such an agent', [
      '2147483641|2147483642|3000|3000|gpg-agent.exe|gpg-agent --homedir C:\\team-repo\\.gnupg --daemon',
      '2147483640|2147483643|3000|3000|sh.exe|sh C:\\team-repo\\.git\\hooks\\post-checkout'], [2_147_483_640]],
    ['waits for a Git process and a shell that only name an agent', [
      '2147483640|2147483641|3000|3000|git.exe|git -C C:\\team-repo commit -m "git fsmonitor--daemon run"',
      '2147483639|2147483641|3000|3000|sh.exe|sh -c "gpg-agent --daemon; C:\\team-repo\\.git\\hooks\\post-checkout"'], [2_147_483_639, 2_147_483_640]],
    ['goes on with an unreadable orphan without a team path', ['2147483640|2147483641|||sh.exe|sh -c hook'], null],
    ['waits for a process with a team path below an orphan without one',
      ['2147483642|2147483643|3000|3000|node.exe|node helper.js', '2147483641|2147483642|3500|3500|cmd.exe|cmd', '2147483640|2147483641|4000|4000|git.exe|git -C C:\\team-repo update-ref'], [2_147_483_640]],
    ['waits for it also while the start time of that orphan cannot be read',
      ['2147483642|2147483643|||node.exe|node helper.js', '2147483640|2147483642|4000|4000|git.exe|git -C C:\\team-repo update-ref'], [2_147_483_640]],
    ['goes on with a process with a team path below an orphan older than the owner',
      ['2147483642|2147483643|500|500|explorer.exe|', '2147483641|2147483642|3000|3000|cmd.exe|cmd', '2147483640|2147483641|4000|4000|git.exe|git -C C:\\team-repo status'], null],
    ['goes on with one below the orphaned terminal that runs the shutdown',
      ['2147483645|2147483643|3000|3000|code.exe|code', shutdownBelow(2_147_483_645), '2147483640|2147483645|3500|3500|node.exe|node tsserver.js C:\\team-repo'], null],
  ] as Array<[string, string[], number[] | null]>)('after the Windows owner has ended, %s', (_name, rows, pids) => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const restorePowerShell = installFakeWindowsPowerShell(['1|0|1|1|System|', ...rows].join('\n') + '\n');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'])).toEqual(
        pids ? { status: 'unknown', pids } : { status: 'stopped' },
      );
    } finally {
      restorePowerShell();
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });

  it.skipIf(process.platform === 'win32')('does not count a verified hook that runs the shutdown among the processes to end', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const restorePowerShell = installFakeWindowsPowerShell(['1|0|1|1|System|', HOOK, shutdownBelow(2_147_483_645)].join('\n') + '\n');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      expect(readWindowsOwnerTree(2_147_483_647, '1000', [], new Set(['2147483645:3000']))).toEqual({ status: 'unknown', pids: [2_147_483_645] });
    } finally {
      restorePowerShell();
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });

  it.skipIf(process.platform === 'win32')('does not end a live Windows owner whose hook runs the shutdown', async () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const restorePowerShell = installFakeWindowsPowerShell(
      ['1|0|1|1|System|', '2147483647|1|1000|1000|owner.exe|', OWNER_GIT, HOOK, shutdownBelow(2_147_483_645)].join('\n') + '\n',
      { afterTermination: '1|0|1|1|System|\n' },
    );
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      await expect(terminateServiceOwnerProcessGroup(2_147_483_647, 'win32:1000', 'win32:1000', 10_000)).resolves.toBe('unknown');
    } finally {
      restorePowerShell();
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });

  it.skipIf(process.platform === 'win32') (
    'ignores a Windows orphan that cannot be tied to the team',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|1|System|',
        '2147483640|2147483641|2000|2000|svchost.exe|C:\\Windows\\System32\\svchost.exe',
        '2147483642|2147483643|2000|2000|sh.exe|sh -c echo unrelated',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'])).toEqual({
          status: 'stopped',
        });
        expect(isServiceOwnerGroupConfirmedStopped(
          2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'],
        )).toBe(true);
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32') (
    'names a child left with the PID of a dead Windows owner instead of terminating it',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-win32-owner-tree-'));
      dirs.push(cwd);
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell(
        ['1|0|1|1|System|', '2147483646|2147483647|2000|2000|git.exe|git status'].join('\n') + '\n',
        { afterTermination: '1|0|1|1|System|\n', expectedTargetCount: 1 },
      );
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        seedServiceTeam(cwd);
        const owner = publishOwnerEpoch(cwd, TEAM, 1, {
          pid: 2_147_483_647,
          processStartedAt: 'win32:1000',
          serviceOwnerStartedAt: 'win32:1000',
          nonce: 'win32-owner',
        });
        writeOwnerIntoConfig(cwd, TEAM, owner);
        const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
        const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
        await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
          .rejects.toThrow(/runtime_owner_group_unverified:pids=.*2147483646/);
        expect(retryLocally).not.toHaveBeenCalled();
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'emits object targets for a mocked Windows owner and its two descendants',
    async () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|1|System|',
        '2147483647|1|1000|1000|owner.exe|',
        '2147483646|2147483647|2000|2000|git.exe|git status',
        '2147483645|2147483647|3000|3000|sh.exe|git hook',
      ].join('\n') + '\n', { afterTermination: '1|0|1|1|System|\n', expectedTargetCount: 3 });
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        await expect(terminateServiceOwnerProcessGroup(2_147_483_647, 'win32:1000', 'win32:1000', 10_000))
          .resolves.toBe('terminated');
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32')('does not end the shared agents below a Windows owner', async () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const agents = [
      '2147483644|2147483646|3000|3000|gpg-agent.exe|gpg-agent --homedir C:\\team-repo\\.gnupg --daemon',
      '2147483643|2147483644|3000|3000|scdaemon.exe|scdaemon --multi-server',
      '2147483642|2147483646|||git.exe|git fsmonitor--daemon run --detach',
    ];
    const restorePowerShell = installFakeWindowsPowerShell([
      '1|0|1|1|System|', '2147483647|1|1000|1000|owner.exe|', '2147483646|2147483647|2000|2000|git.exe|git merge',
      '2147483645|2147483646|3000|3000|sh.exe|sh C:\\team-repo\\.git\\hooks\\post-merge', ...agents,
    ].join('\n') + '\n', { afterTermination: ['1|0|1|1|System|', ...agents, ''].join('\n'), expectedTargetCount: 3 });
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      await expect(terminateServiceOwnerProcessGroup(2_147_483_647, 'win32:1000', 'win32:1000', 10_000, ['C:\\team-repo'])).resolves.toBe('terminated');
    } finally {
      restorePowerShell();
      if (original) Object.defineProperty(process, 'platform', original);
    }
    // The script looks for more children itself and has to leave out the same ones.
    expect(windowsOwnerTreeTerminationScript([{ pid: 2_147_483_647, startTicks: '1000' }], Date.now())).toContain(`if (${WINDOWS_AGENT_ROW}) { continue }`);
  });

  it.skipIf(process.platform === 'win32') (
    'refuses local cleanup with the tied Windows orphan pid without terminating it',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-win32-owner-orphan-'));
      dirs.push(cwd);
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell(
        [
          '1|0|1|1|System|',
          `2147483640|2147483641|2000|2000|sh.exe|sh -c hook ${cwd}/.git/hooks/post-checkout`,
        ].join('\n') + '\n',
        { killExit: 6 },
      );
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        seedServiceTeam(cwd);
        const owner = publishOwnerEpoch(cwd, TEAM, 1, {
          pid: 2_147_483_647,
          processStartedAt: 'win32:1000',
          serviceOwnerStartedAt: 'win32:1000',
          nonce: 'win32-owner-orphan',
        });
        writeOwnerIntoConfig(cwd, TEAM, owner);
        const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
        const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
        await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
          .rejects.toThrow(/runtime_owner_group_unverified:pids=.*2147483640/);
        expect(retryLocally).not.toHaveBeenCalled();
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32') (
    'still allows cleanup when the only Windows orphan is unrelated to the team',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-win32-unrelated-orphan-'));
      dirs.push(cwd);
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell(
        [
          '1|0|1|1|System|',
          '2147483640|2147483641|2000|2000|svchost.exe|C:\\Windows\\System32\\svchost.exe',
        ].join('\n') + '\n',
      );
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        seedServiceTeam(cwd);
        const owner = publishOwnerEpoch(cwd, TEAM, 1, {
          pid: 2_147_483_647,
          processStartedAt: 'win32:1000',
          serviceOwnerStartedAt: 'win32:1000',
          nonce: 'win32-owner-unrelated',
        });
        writeOwnerIntoConfig(cwd, TEAM, owner);
        const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
        const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
        await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)())
          .resolves.toEqual({ outcome: 'cleaned' });
        expect(retryLocally).toHaveBeenCalledTimes(1);
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );


  it.skipIf(process.platform === 'win32')(
    'does not report a Windows owner tree as terminated when that cannot be verified',
    async () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|1|System|',
        '2147483647|1|1000|1000|owner.exe|',
        '2147483646|2147483647|2000|2000|git.exe|git status',
      ].join('\n') + '\n', { killExit: 6 });
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        await expect(terminateServiceOwnerProcessGroup(2_147_483_647, 'win32:1000', 'win32:1000', 10_000))
          .resolves.toBe('unknown');
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );
});
