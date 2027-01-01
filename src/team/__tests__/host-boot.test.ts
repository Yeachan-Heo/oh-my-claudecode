import { afterEach, describe, expect, it, vi } from 'vitest';
import { isBootId, isTeamFromEarlierBoot } from '../host-boot.js';
import { machineIdNow } from '../../../scripts/lib/session-recover.mjs';
import type { TeamConfig } from '../types.js';

type HostBoot = NonNullable<TeamConfig['host_boot']>;

const LINUX_HOST: HostBoot = { machine_id: 'machine-a', hostname: 'host-a', boot_id: 'boot-1', boot_time: 1_000_000 };
const MAC_HOST: HostBoot = { machine_id: 'ioplatform:UUID-1', hostname: 'mac-a', boot_id: 'mac-boot-1', boot_time: 1_000_000 };
const WINDOWS_HOST: HostBoot = { machine_id: 'machine-w', hostname: 'win-a', boot_id: null, boot_time: 1_000_000 };

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value });
}

// A fresh module per case, so the IOPlatformUUID kept for the process starts empty, and a spy stands in for ioreg.
async function loadHostBootWithIoreg(spawnSync: (...args: unknown[]) => unknown) {
  vi.resetModules();
  vi.doMock('node:child_process', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:child_process')>()),
    spawnSync,
  }));
  return import('../host-boot.js');
}

afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  vi.doUnmock('node:child_process');
  vi.resetModules();
});

describe('isTeamFromEarlierBoot', () => {
  it('is true for another boot id of the same machine and host', () => {
    expect(isTeamFromEarlierBoot({ host_boot: LINUX_HOST }, { ...LINUX_HOST, boot_id: 'boot-2' })).toBe(true);
  });

  it('is false for another machine', () => {
    expect(isTeamFromEarlierBoot({ host_boot: LINUX_HOST }, { ...LINUX_HOST, machine_id: 'machine-b', boot_id: 'boot-2' })).toBe(false);
  });

  it('is false for another host name with the same machine id, as on a cloned machine', () => {
    expect(isTeamFromEarlierBoot({ host_boot: LINUX_HOST }, { ...LINUX_HOST, hostname: 'host-b', boot_id: 'boot-2' })).toBe(false);
  });

  it('is false for the same boot id, whatever the boot time', () => {
    expect(isTeamFromEarlierBoot({ host_boot: LINUX_HOST }, { ...LINUX_HOST, boot_time: 1_000_900 })).toBe(false);
  });

  it('is false for the same boot id when the clock jumped by an hour: a live team is not taken for a dead one', () => {
    expect(isTeamFromEarlierBoot({ host_boot: LINUX_HOST }, { ...LINUX_HOST, boot_time: 1_003_600 })).toBe(false);
  });

  it('is false for a team with no host record', () => {
    expect(isTeamFromEarlierBoot({}, LINUX_HOST)).toBe(false);
  });

  it('is false when the current boot id is unknown, whatever the boot time, so a clock that jumps leaves a live team alive', () => {
    expect(isTeamFromEarlierBoot({ host_boot: LINUX_HOST }, { ...LINUX_HOST, boot_id: null, boot_time: 1_003_600 })).toBe(false);
    expect(isTeamFromEarlierBoot({ host_boot: LINUX_HOST }, { ...LINUX_HOST, boot_id: null, boot_time: 1_000_060 })).toBe(false);
  });

  it('is false when the recorded boot id is unknown, whatever the boot time', () => {
    const recorded = { ...LINUX_HOST, boot_id: null };
    expect(isTeamFromEarlierBoot({ host_boot: recorded }, { ...LINUX_HOST, boot_time: 1_003_600 })).toBe(false);
    expect(isTeamFromEarlierBoot({ host_boot: recorded }, { ...LINUX_HOST, boot_id: 'boot-2', boot_time: 1_003_600 })).toBe(false);
  });

  it('is false when no boot id is known on either side and the boot time moved within the tolerance', () => {
    expect(isTeamFromEarlierBoot({ host_boot: WINDOWS_HOST }, { ...WINDOWS_HOST, boot_time: 1_000_060 })).toBe(false);
  });

  it('is true when no boot id is known on either side and the boot time moved beyond the tolerance, as after a Windows restart', () => {
    expect(isTeamFromEarlierBoot({ host_boot: WINDOWS_HOST }, { ...WINDOWS_HOST, boot_time: 1_000_600 })).toBe(true);
  });

  it('ignores a renamed host when both machine ids are the same IOPlatformUUID', () => {
    expect(isTeamFromEarlierBoot({ host_boot: MAC_HOST }, { ...MAC_HOST, hostname: 'mac-renamed', boot_id: 'mac-boot-2' })).toBe(true);
  });

  it('is false for another IOPlatformUUID', () => {
    expect(isTeamFromEarlierBoot({ host_boot: MAC_HOST }, { ...MAC_HOST, machine_id: 'ioplatform:UUID-2', boot_id: 'mac-boot-2' })).toBe(false);
  });
});

describe('isBootId', () => {
  it.each<[string, unknown, boolean]>([
    ['a kernel UUID', '11111111-1111-4111-8111-111111111111', true],
    ['a Windows boot counter', 'winboot:9', true],
    ['a zero Windows boot counter', 'winboot:0', true],
    ['a Windows counter without a number', 'winboot:', false],
    ['a Windows counter with a sign', 'winboot:-1', false],
    ['a Windows counter in hex', 'winboot:0x9', false],
    ['an unknown boot id', 'boot-earlier', false],
    ['a boot id with a leading space', ' winboot:9', false],
    ['a number', 9, false],
  ])('accepts only kernel UUIDs and Windows boot counters: %s', (_name, value, ok) => {
    expect(isBootId(value)).toBe(ok);
  });
});

describe('isTeamFromEarlierBoot with Windows boot counters', () => {
  const WINDOWS_HOST: HostBoot = { machine_id: 'machine-w', hostname: 'host-w', boot_id: 'winboot:9', boot_time: 1_000_000 };

  it('is true for a later Windows boot counter of the same machine and host', () => {
    expect(isTeamFromEarlierBoot({ host_boot: WINDOWS_HOST }, { ...WINDOWS_HOST, boot_id: 'winboot:10' })).toBe(true);
  });

  it('is false for the same Windows boot counter, whatever the boot time', () => {
    expect(isTeamFromEarlierBoot({ host_boot: WINDOWS_HOST }, { ...WINDOWS_HOST, boot_time: 1_000_900 })).toBe(false);
  });
});

describe('readBootId on Windows', () => {
  const REG_OUTPUT = '\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters\r\n'
    + '    BootId    REG_DWORD    0x9\r\n\r\n';

  it('reads the boot counter from reg.exe as a decimal winboot id, and keeps a successful read', async () => {
    const spawnSync = vi.fn((..._args: unknown[]) => ({ status: 0, stdout: REG_OUTPUT }));
    const { readBootId } = await loadHostBootWithIoreg(spawnSync);
    setPlatform('win32');
    expect([readBootId(), readBootId()]).toEqual(['winboot:9', 'winboot:9']);
    expect(spawnSync).toHaveBeenCalledTimes(1);
    const [command, commandArgs, options] = spawnSync.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
    expect(command).toMatch(/System32[\\/]reg\.exe$/);
    expect(commandArgs).toEqual(expect.arrayContaining(['query', '/v', 'BootId']));
    expect(options).toMatchObject({ timeout: 1_000, windowsHide: true });
  });

  it('reads again after a failed read, and ignores output without a numeric counter', async () => {
    const spawnSync = vi.fn()
      .mockReturnValueOnce({ status: 1, stdout: '' })
      .mockReturnValueOnce({ status: 0, stdout: '    BootId    REG_SZ    nine\r\n' })
      .mockReturnValue({ status: 0, stdout: REG_OUTPUT });
    const { readBootId } = await loadHostBootWithIoreg(spawnSync);
    setPlatform('win32');
    expect([readBootId(), readBootId(), readBootId(), readBootId()]).toEqual([null, null, 'winboot:9', 'winboot:9']);
    expect(spawnSync).toHaveBeenCalledTimes(3);
  });
});

describe('hostBootNow', () => {
  it('reads the IOPlatformUUID and boot session UUID on macOS once and keeps them for the process', async () => {
    const spawnSync = vi.fn((...args: unknown[]) => {
      const [command, commandArgs] = args as [string, string[]];
      if (command === '/usr/sbin/ioreg') return { status: 0, stdout: '{\n  "IOPlatformUUID" = "ABC-123"\n}' };
      if (command === '/usr/sbin/sysctl' && commandArgs.join(' ') === '-n kern.bootsessionuuid') {
        return { status: 0, stdout: '11111111-1111-4111-8111-111111111111\n' };
      }
      return { status: 1, stdout: '' };
    });
    const { hostBootNow } = await loadHostBootWithIoreg(spawnSync);
    setPlatform('darwin');
    expect(hostBootNow().machine_id).toBe('ioplatform:ABC-123');
    expect(hostBootNow().boot_id).toBe('11111111-1111-4111-8111-111111111111');
    expect(hostBootNow().machine_id).toBe('ioplatform:ABC-123');
    expect(hostBootNow().boot_id).toBe('11111111-1111-4111-8111-111111111111');
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });

  it('falls back to machineIdNow and no boot id when macOS probes fail', async () => {
    const spawnSync = vi.fn(() => ({ status: 1, stdout: '' }));
    const { hostBootNow } = await loadHostBootWithIoreg(spawnSync);
    setPlatform('darwin');
    expect(hostBootNow().machine_id).toBe(machineIdNow());
    expect(hostBootNow().boot_id).toBeNull();
  });

  it('reads the macOS boot session id again after a failed read', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const spawnSync = vi.fn()
      .mockReturnValueOnce({ status: null, stdout: '' })
      .mockReturnValue({ status: 0, stdout: `${id}\n` });
    const { readBootId } = await loadHostBootWithIoreg(spawnSync);
    setPlatform('darwin');
    expect([readBootId(), readBootId(), readBootId()]).toEqual([null, id, id]);
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });

  it('ignores a malformed macOS boot session id', async () => {
    const spawnSync = vi.fn((...args: unknown[]) => (args[0] === '/usr/sbin/sysctl'
      ? { status: 0, stdout: 'boot-earlier\n' }
      : { status: 1, stdout: '' }));
    const { readBootId } = await loadHostBootWithIoreg(spawnSync);
    setPlatform('darwin');
    expect(readBootId()).toBeNull();
  });

  it('does not run macOS probes outside macOS', async () => {
    const spawnSync = vi.fn(() => ({ status: 0, stdout: '"IOPlatformUUID" = "ABC-123"' }));
    const { hostBootNow } = await loadHostBootWithIoreg(spawnSync);
    setPlatform('linux');
    expect(hostBootNow().machine_id).toBe(machineIdNow());
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
