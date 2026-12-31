import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  BOOT_CHANGE_TOLERANCE_SECONDS,
  bootTimeNow,
  hostnameNow,
  machineIdNow,
} from '../../scripts/lib/session-recover.mjs';
import type { TeamConfig } from './types.js';

type HostBoot = NonNullable<TeamConfig['host_boot']>;

const IOPLATFORM_PREFIX = 'ioplatform:';
const MAC_PROBE_TIMEOUT_MS = 1_000;
const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';
const KERN_BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// The IOPlatformUUID of this macOS machine, once a read succeeded. It does not change within a process.
let ioPlatformMachineId: string | null = null;
// The boot session UUID of this macOS boot, once a read succeeded. It does not change within a process.
let darwinBootId: string | null | undefined;

function readIoPlatformMachineId(): string | null {
  try {
    const result = spawnSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
      encoding: 'utf8',
      timeout: MAC_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    const found = result.status === 0 ? /"IOPlatformUUID" = "([^"]+)"/.exec(result.stdout ?? '') : null;
    return found ? `${IOPLATFORM_PREFIX}${found[1]}` : null;
  } catch {
    return null;
  }
}

function readDarwinBootId(): string | null {
  try {
    const result = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
      encoding: 'utf8',
      timeout: MAC_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    const id = result.status === 0 ? result.stdout?.trim() : '';
    return id && KERN_BOOT_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** The kernel boot id of this boot: Linux /proc/sys/kernel/random/boot_id, macOS kern.bootsessionuuid; null where unavailable. */
export function readBootId(): string | null {
  if (process.platform === 'linux') {
    try {
      return readFileSync(BOOT_ID_PATH, 'utf8').trim() || null;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    if (darwinBootId === undefined) darwinBootId = readDarwinBootId();
    return darwinBootId;
  }
  return null;
}

/** The identity of the machine and boot this process runs in, as a team config records it. */
export function hostBootNow(): HostBoot {
  if (process.platform === 'darwin') ioPlatformMachineId ??= readIoPlatformMachineId();
  return {
    machine_id: ioPlatformMachineId ?? machineIdNow(),
    hostname: hostnameNow(),
    boot_id: readBootId(),
    boot_time: bootTimeNow(),
  };
}

/**
 * True when the machine of the team's recorded host restarted since the team was written: the same machine id and host name,
 * and another boot. A host name is not compared when both machine ids are IOPlatformUUIDs (a renamed Mac is still the same Mac).
 * Where both boot ids are known they decide; elsewhere the boot times decide. The pid namespace is not part of the judgement:
 * a restart ends the processes of every namespace on the machine.
 */
export function isTeamFromEarlierBoot(config: Pick<TeamConfig, 'host_boot'>, now: HostBoot = hostBootNow()): boolean {
  const recorded = config.host_boot;
  if (!recorded) return false;
  if (recorded.machine_id !== now.machine_id) return false;
  if (!now.machine_id.startsWith(IOPLATFORM_PREFIX) && recorded.hostname !== now.hostname) return false;
  if (recorded.boot_id !== null && now.boot_id !== null) return recorded.boot_id !== now.boot_id;
  return Math.abs(now.boot_time - recorded.boot_time) > BOOT_CHANGE_TOLERANCE_SECONDS;
}
