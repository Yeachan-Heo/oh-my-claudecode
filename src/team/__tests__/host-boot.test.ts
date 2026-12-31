import { afterEach, describe, expect, it, vi } from 'vitest';
import { isBootIdChanged, isTeamFromEarlierBoot } from '../host-boot.js';
import { machineIdNow } from '../../../scripts/lib/session-recover.mjs';
import type { TeamConfig } from '../types.js';

type HostBoot = NonNullable<TeamConfig['host_boot']>;

const LINUX_HOST: HostBoot = { machine_id: 'machine-a', hostname: 'host-a', boot_id: 'boot-1', boot_time: 1_000_000 };
const MAC_HOST: HostBoot = { machine_id: 'ioplatform:UUID-1', hostname: 'mac-a', boot_id: null, boot_time: 1_000_000 };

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

describe('isBootIdChanged', () => {
  it('needs two known boot ids that differ', () => {
    expect(isBootIdChanged({ host_boot: LINUX_HOST }, { ...LINUX_HOST, boot_id: 'boot-2' })).toBe(true);
    expect(isBootIdChanged({ host_boot: LINUX_HOST }, LINUX_HOST)).toBe(false);
    expect(isBootIdChanged({ host_boot: LINUX_HOST }, { ...LINUX_HOST, boot_id: null, boot_time: 9_000_000 })).toBe(false);
    expect(isBootIdChanged({ host_boot: MAC_HOST }, { ...MAC_HOST, boot_id: 'boot-2' })).toBe(false);
    expect(isBootIdChanged({}, LINUX_HOST)).toBe(false);
  });
});

describe('isTeamFromEarlierBoot', () => {
  it('is true for another boot id of the same machine and host', () => {
    expect(isTeamFromEarlierBoot({ host_boot: LINUX_HOST }, { ...LINUX_HOST, boot_id: 'boot-2' })).toBe(true);
  });

  it('is false for another machine', () => {
    expect(isTeamFromEarlierBoot({ host_boot: LINUX_HOST }, { ...LINUX_HOST, machine_id: 'machine-b', boot_id: 'boot-2' })).toBe(false);
  });

  it('is false for the same boot id, whatever the boot time', () => {
    expect(isTeamFromEarlierBoot({ host_boot: LINUX_HOST }, { ...LINUX_HOST, boot_time: 1_000_900 })).toBe(false);
  });

  it('is false for a team with no host record', () => {
    expect(isTeamFromEarlierBoot({}, LINUX_HOST)).toBe(false);
  });

  it('compares boot times where no boot id is known: 60 s is the same boot, 600 s another one', () => {
    expect(isTeamFromEarlierBoot({ host_boot: MAC_HOST }, { ...MAC_HOST, boot_time: 1_000_060 })).toBe(false);
    expect(isTeamFromEarlierBoot({ host_boot: MAC_HOST }, { ...MAC_HOST, boot_time: 1_000_600 })).toBe(true);
  });

  it('ignores a renamed host when both machine ids are the same IOPlatformUUID', () => {
    expect(isTeamFromEarlierBoot({ host_boot: MAC_HOST }, { ...MAC_HOST, hostname: 'mac-renamed', boot_time: 1_000_600 })).toBe(true);
  });

  it('is false for another IOPlatformUUID', () => {
    expect(isTeamFromEarlierBoot({ host_boot: MAC_HOST }, { ...MAC_HOST, machine_id: 'ioplatform:UUID-2', boot_time: 1_000_600 })).toBe(false);
  });
});

describe('hostBootNow', () => {
  it('reads the IOPlatformUUID on macOS once and keeps it for the process', async () => {
    const spawnSync = vi.fn()
      .mockReturnValueOnce({ status: 0, stdout: '{\n  "IOPlatformUUID" = "ABC-123"\n}' })
      .mockReturnValue({ status: 1, stdout: '' });
    const { hostBootNow } = await loadHostBootWithIoreg(spawnSync);
    setPlatform('darwin');
    expect(hostBootNow().machine_id).toBe('ioplatform:ABC-123');
    expect(hostBootNow().machine_id).toBe('ioplatform:ABC-123');
    expect(spawnSync).toHaveBeenCalledOnce();
  });

  it('falls back to machineIdNow when ioreg fails', async () => {
    const spawnSync = vi.fn(() => ({ status: 1, stdout: '' }));
    const { hostBootNow } = await loadHostBootWithIoreg(spawnSync);
    setPlatform('darwin');
    expect(hostBootNow().machine_id).toBe(machineIdNow());
  });

  it('does not run ioreg outside macOS', async () => {
    const spawnSync = vi.fn(() => ({ status: 0, stdout: '"IOPlatformUUID" = "ABC-123"' }));
    const { hostBootNow } = await loadHostBootWithIoreg(spawnSync);
    setPlatform('linux');
    expect(hostBootNow().machine_id).toBe(machineIdNow());
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
