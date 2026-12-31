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
const IOREG_TIMEOUT_MS = 1_000;
const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';

// The IOPlatformUUID of this macOS machine, once a read succeeded. It does not change within a process.
let ioPlatformMachineId: string | null = null;

function readIoPlatformMachineId(): string | null {
  try {
    const result = spawnSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
      encoding: 'utf8',
      timeout: IOREG_TIMEOUT_MS,
      windowsHide: true,
    });
    const found = result.status === 0 ? /"IOPlatformUUID" = "([^"]+)"/.exec(result.stdout ?? '') : null;
    return found ? `${IOPLATFORM_PREFIX}${found[1]}` : null;
  } catch {
    return null;
  }
}

function readBootId(): string | null {
  if (process.platform !== 'linux') return null;
  try {
    return readFileSync(BOOT_ID_PATH, 'utf8').trim() || null;
  } catch {
    return null;
  }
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

/** Whether two known boot ids differ: proof of a restart that does not depend on the clock. */
export function isBootIdChanged(config: Pick<TeamConfig, 'host_boot'>, now: HostBoot = hostBootNow()): boolean {
  const recorded = config.host_boot?.boot_id ?? null;
  return recorded !== null && now.boot_id !== null && recorded !== now.boot_id;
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
