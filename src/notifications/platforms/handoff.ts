/**
 * Handoff gate of a chat adapter. Without handoff settings the adapter forwards every notification. With them,
 * a notification goes out only when the screen has been locked for longer than the idle time, or when the presence
 * command exits 0. The settings come from OMC_<ID>_HANDOFF_IDLE_SECONDS and OMC_<ID>_HANDOFF_PRESENCE_CMD.
 * The lock start is kept only while later dispatches still see the lock: a lock that starts and ends between two
 * dispatches leaves the older start in the state file until a dispatch sees the screen unlocked.
 */

import { existsSync, readFileSync } from "node:fs";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import { isScreenLocked, presenceCommandOk } from "../../lib/presence.js";
import { writeSecureJson } from "./secure-json.js";
import { platformSwitchName } from "./registry.js";

export interface HandoffSettings {
  idleSeconds: number;
  presenceCmd?: string;
}

export interface PresenceSensor {
  isScreenLocked(): boolean;
  presenceCommandOk(command: string): boolean;
}

/** A probe answer is reused this long, so the adapters of one dispatch share one probe instead of one each. */
const PROBE_REUSE_MS = 2000;

/** Wraps a sensor so that a probe runs again only after PROBE_REUSE_MS; the screen probe and each command have their own answer. */
export function cachedPresenceSensor(sensor: PresenceSensor, now: () => number = Date.now): PresenceSensor {
  let locked = { at: Number.NEGATIVE_INFINITY, value: false };
  const commands = new Map<string, { at: number; value: boolean }>();
  return {
    isScreenLocked: () => {
      if (now() - locked.at >= PROBE_REUSE_MS) locked = { at: now(), value: sensor.isScreenLocked() };
      return locked.value;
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

export const defaultPresenceSensor: PresenceSensor = cachedPresenceSensor({
  isScreenLocked: () => isScreenLocked(),
  presenceCommandOk: (command) => presenceCommandOk(command),
});

/** Handoff settings of a platform, or undefined when handoff is not configured (forward only). */
export function handoffSettings(platform: string, env: NodeJS.ProcessEnv = process.env): HandoffSettings | undefined {
  const prefix = platformSwitchName(platform);
  const raw = env[`${prefix}_HANDOFF_IDLE_SECONDS`];
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  const presenceCmd = env[`${prefix}_HANDOFF_PRESENCE_CMD`]?.trim();
  return { idleSeconds: Number(raw.trim()), presenceCmd: presenceCmd ? presenceCmd : undefined };
}

export function handoffStatePath(platform: string): string {
  return getGlobalOmcStatePath("notify", `handoff-${platform}.json`);
}

/** When the screen was first seen locked in the current lock; the state file keeps it across hook processes. */
function lockedSince(file: string, locked: boolean, now: number): number | undefined {
  let stored: number | undefined;
  if (existsSync(file)) {
    try {
      const value = (JSON.parse(readFileSync(file, "utf-8")) as { lockedSince?: unknown }).lockedSince;
      stored = typeof value === "number" ? value : undefined;
    } catch {
      stored = undefined;
    }
  }
  if (!locked) {
    if (stored !== undefined) writeSecureJson(file, {});
    return undefined;
  }
  if (stored !== undefined) return stored;
  writeSecureJson(file, { lockedSince: now });
  return now;
}

/**
 * Whether a notification for the platform goes out now. Settings absent: always. Presence command exit 0: always.
 * Otherwise: only while the screen has been locked for longer than idleSeconds.
 */
export function handoffAllows(
  platform: string,
  sensor: PresenceSensor = defaultPresenceSensor,
  env: NodeJS.ProcessEnv = process.env,
  stateFile: string = handoffStatePath(platform),
  now: number = Date.now(),
): boolean {
  const settings = handoffSettings(platform, env);
  if (settings === undefined) return true;

  const locked = sensor.isScreenLocked();
  const since = lockedSince(stateFile, locked, now);
  if (settings.presenceCmd !== undefined && sensor.presenceCommandOk(settings.presenceCmd)) return true;
  return since !== undefined && now - since > settings.idleSeconds * 1000;
}
