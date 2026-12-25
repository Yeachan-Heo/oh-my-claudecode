/**
 * Handoff gate of a chat adapter. Without handoff settings the adapter forwards every notification. With them,
 * a notification goes out when the presence command exits 0, and otherwise while the screen is locked or its state is
 * unknown; it is held only while the screen is unlocked. The gate is switched on by a whole number in
 * OMC_<ID>_HANDOFF_IDLE_SECONDS. That value is not read: the system gives no lock start to count from. The presence
 * command comes from OMC_<ID>_HANDOFF_PRESENCE_CMD.
 */

import { platformSwitchName } from "./registry.js";
import { presenceCommandOk, readScreenLock, type ScreenLockReading } from "../../lib/presence.js";

export interface HandoffSettings {
  presenceCmd?: string;
}

export interface PresenceSensor {
  screenLock(): ScreenLockReading;
  presenceCommandOk(command: string): boolean;
}

/** A probe answer is reused this long, so the adapters of one dispatch share one probe instead of one each. */
const PROBE_REUSE_MS = 2000;

/**
 * Wraps a sensor so that a probe runs again only after PROBE_REUSE_MS; the screen probe and each command have their own
 * answer. Used for one dispatch only: a held notification is not sent again, so a later one must read the lock anew.
 */
export function cachedPresenceSensor(sensor: PresenceSensor, now: () => number = Date.now): PresenceSensor {
  let screen: { at: number; value: ScreenLockReading } | undefined;
  const commands = new Map<string, { at: number; value: boolean }>();
  return {
    screenLock: () => {
      if (!screen || now() - screen.at >= PROBE_REUSE_MS) screen = { at: now(), value: sensor.screenLock() };
      return screen.value;
    },
    presenceCommandOk: (command) => {
      const hit = commands.get(command);
      if (hit && now() - hit.at < PROBE_REUSE_MS) return hit.value;
      const value = sensor.presenceCommandOk(command);
      commands.set(command, { at: now(), value });
      return value;
    },
  };
}

export const defaultPresenceSensor: PresenceSensor = {
  screenLock: () => readScreenLock(),
  presenceCommandOk: (command) => presenceCommandOk(command),
};

/** Handoff settings of a platform, or undefined when handoff is not configured (forward only). */
export function handoffSettings(platform: string, env: NodeJS.ProcessEnv = process.env): HandoffSettings | undefined {
  const prefix = platformSwitchName(platform);
  // The switch is set by a whole number; the number itself is not used.
  const raw = env[`${prefix}_HANDOFF_IDLE_SECONDS`];
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  const presenceCmd = env[`${prefix}_HANDOFF_PRESENCE_CMD`]?.trim();
  return { presenceCmd: presenceCmd ? presenceCmd : undefined };
}

/**
 * Whether a notification for the platform goes out now. Settings absent: always. Presence command exit 0: always.
 * Screen unlocked: never. Screen locked or state unknown: always.
 */
export function handoffAllows(
  platform: string,
  sensor: PresenceSensor = defaultPresenceSensor,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const settings = handoffSettings(platform, env);
  if (settings === undefined) return true;
  if (settings.presenceCmd !== undefined && sensor.presenceCommandOk(settings.presenceCmd)) return true;
  return sensor.screenLock().state !== "unlocked";
}
