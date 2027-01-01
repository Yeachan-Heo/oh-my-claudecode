import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { BOOT_CHANGE_TOLERANCE_SECONDS, bootTimeNow, hostnameNow, machineIdNow } from '../../scripts/lib/session-recover.mjs';
import type { TeamConfig } from './types.js';

type HostBoot = NonNullable<TeamConfig['host_boot']>;

const IOPLATFORM_PREFIX = 'ioplatform:';
const WINDOWS_BOOT_PREFIX = 'winboot:';
const PROBE_TIMEOUT_MS = 1_000;
const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';
const KERN_BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const WINDOWS_BOOT_ID = /^winboot:\d+$/;
const WINDOWS_BOOT_COUNTER = /\bBootId\s+REG_(?:DWORD|QWORD)\s+0x([0-9a-f]+)\b/i;

// The IOPlatformUUID of this macOS machine, once a read succeeded. It does not change within a process.
let ioPlatformMachineId: string | null = null;
// The boot session UUID of this macOS boot, once a read succeeded. It does not change within a process.
let darwinBootId: string | null = null;
// The boot counter of this Windows boot, once a read succeeded. It does not change within a process.
let windowsBootId: string | null = null;

/** True for a boot id this module can produce: a kernel UUID, or a Windows boot counter `winboot:<number>`. */
export function isBootId(value: unknown): value is string {
  return typeof value === 'string' && (KERN_BOOT_ID.test(value) || WINDOWS_BOOT_ID.test(value));
}

function readIoPlatformMachineId(): string | null {
  try {
    const result = spawnSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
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
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    const id = result.status === 0 ? result.stdout?.trim() : '';
    return id && KERN_BOOT_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** The boot counter of this Windows boot, which the system raises at every successful start; null when reg.exe cannot answer. */
function readWindowsBootId(): string | null {
  try {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const result = spawnSync(`${systemRoot}\\System32\\reg.exe`, [
      'query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters', '/v', 'BootId',
    ], {
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    const hex = result.status === 0 ? WINDOWS_BOOT_COUNTER.exec(result.stdout ?? '')?.[1] : undefined;
    const counter = hex === undefined ? NaN : parseInt(hex, 16);
    return Number.isSafeInteger(counter) ? `${WINDOWS_BOOT_PREFIX}${counter}` : null;
  } catch {
    return null;
  }
}

/** The boot id of this boot: Linux /proc/sys/kernel/random/boot_id, macOS kern.bootsessionuuid, Windows BootId counter; null where unavailable. */
export function readBootId(): string | null {
  if (process.platform === 'linux') {
    try {
      return readFileSync(BOOT_ID_PATH, 'utf8').trim() || null;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    return darwinBootId ??= readDarwinBootId();
  }
  if (process.platform === 'win32') {
    return windowsBootId ??= readWindowsBootId();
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
 * and another boot id. A host name is not compared when both machine ids are IOPlatformUUIDs (a renamed Mac is still the same Mac).
 * Where both boot ids are known they decide, and a boot time is not compared: a clock that jumps would make a live team look restarted.
 * Where only one boot id is known the state is unknown, and this is false. Where neither is known (Windows, macOS without a session
 * id) the boot times decide, within BOOT_CHANGE_TOLERANCE_SECONDS. The pid namespace is not part of the judgement: a restart ends
 * the processes of every namespace on the machine.
 */
export function isTeamFromEarlierBoot(config: Pick<TeamConfig, 'host_boot'>, now: HostBoot = hostBootNow()): boolean {
  const recorded = config.host_boot;
  if (!recorded) return false;
  if (recorded.machine_id !== now.machine_id) return false;
  if (!now.machine_id.startsWith(IOPLATFORM_PREFIX) && recorded.hostname !== now.hostname) return false;
  if (recorded.boot_id !== null && now.boot_id !== null) return recorded.boot_id !== now.boot_id;
  if (recorded.boot_id !== null || now.boot_id !== null) return false;
  return Math.abs(now.boot_time - recorded.boot_time) > BOOT_CHANGE_TOLERANCE_SECONDS;
}
