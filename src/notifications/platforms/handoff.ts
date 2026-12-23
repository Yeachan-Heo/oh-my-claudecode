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

/** A command answer is reused this long, so the adapters of one dispatch run the command once instead of once each. */
const COMMAND_REUSE_MS = 2000;

/**
 * Wraps a sensor so that a presence command runs again only after COMMAND_REUSE_MS; each command has its own answer. The
 * screen probe passes through: readScreenLock reuses its answer itself.
 */
export function cachedPresenceSensor(sensor: PresenceSensor, now: () => number = Date.now): PresenceSensor {
  const commands = new Map<string, { at: number; value: boolean }>();
  return {
    screenLock: () => sensor.screenLock(),
    presenceCommandOk: (command) => {
      const hit = commands.get(command);
      if (hit && now() - hit.at < COMMAND_REUSE_MS) return hit.value;
      const value = sensor.presenceCommandOk(command);
      commands.set(command, { at: now(), value });
      return value;
    },
  };
}

export const defaultPresenceSensor: PresenceSensor = cachedPresenceSensor({
  screenLock: () => readScreenLock(),
  presenceCommandOk: (command) => presenceCommandOk(command),
});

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
