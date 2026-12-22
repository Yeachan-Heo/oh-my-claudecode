/**
 * Handoff gate of a chat adapter. Without handoff settings the adapter forwards every notification. With them,
 * a notification goes out when the presence command exits 0, or when the screen has been locked for at least
 * idleSeconds, counted from the lock time the system reports. A screen state the system cannot read, and a lock
 * whose start the system does not report, never hold a notification. The settings come from
 * OMC_<ID>_HANDOFF_IDLE_SECONDS and OMC_<ID>_HANDOFF_PRESENCE_CMD.
 */

import { platformSwitchName } from "./registry.js";
import { presenceCommandOk, readScreenLock, type ScreenLockReading } from "../../lib/presence.js";

export interface HandoffSettings {
  idleSeconds: number;
  presenceCmd?: string;
}

export interface PresenceSensor {
  screenLock(): ScreenLockReading;
  presenceCommandOk(command: string): boolean;
}

export const defaultPresenceSensor: PresenceSensor = {
  screenLock: () => readScreenLock(),
  presenceCommandOk: (command) => presenceCommandOk(command),
};

/** Handoff settings of a platform, or undefined when handoff is not configured (forward only). */
export function handoffSettings(platform: string, env: NodeJS.ProcessEnv = process.env): HandoffSettings | undefined {
  const prefix = platformSwitchName(platform);
  const raw = env[`${prefix}_HANDOFF_IDLE_SECONDS`];
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  const presenceCmd = env[`${prefix}_HANDOFF_PRESENCE_CMD`]?.trim();
  return { idleSeconds: Number(raw.trim()), presenceCmd: presenceCmd ? presenceCmd : undefined };
}

/**
 * Whether a notification for the platform goes out now. Settings absent: always. Presence command exit 0: always.
 * Screen unlocked: never. Screen locked: once the lock has lasted idleSeconds by the system's clock. Screen state
 * unknown, or lock time not reported: always. `_stateFile` is no longer read; it keeps the dispatcher's call shape.
 */
export function handoffAllows(
  platform: string,
  sensor: PresenceSensor = defaultPresenceSensor,
  env: NodeJS.ProcessEnv = process.env,
  _stateFile?: string,
  now: number = Date.now(),
): boolean {
  const settings = handoffSettings(platform, env);
  if (settings === undefined) return true;
  if (settings.presenceCmd !== undefined && sensor.presenceCommandOk(settings.presenceCmd)) return true;

  const screen = sensor.screenLock();
  if (screen.state === "unlocked") return false;
  if (screen.state === "unknown" || screen.lockedSinceMs === undefined) return true;
  return now - screen.lockedSinceMs >= settings.idleSeconds * 1000;
}
