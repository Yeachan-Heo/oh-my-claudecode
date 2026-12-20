/**
 * Presence sensor: whether the screen is locked, and the exit status of a user command that answers the same
 * question. Used by the chat handoff gate; E27b-02 extends it.
 */

import { spawnSync } from "node:child_process";

const COMMAND_TIMEOUT_MS = 5000;
/** The lock probes are quick local calls; a hung one must not hold a hook for long. */
const LOCK_PROBE_TIMEOUT_MS = 1000;
/** One answer is reused this long, so the platforms of one dispatch share a single probe. */
const LOCK_CACHE_MS = 5000;

let lockCache: { platform: NodeJS.Platform; at: number; locked: boolean } | undefined;

/** Standard output of a command, or "" when it cannot run. */
function commandOutput(file: string, args: string[], timeout: number): string {
  const result = spawnSync(file, args, { encoding: "utf-8", timeout });
  return result.error ? "" : result.stdout;
}

function probeScreenLocked(platform: NodeJS.Platform): boolean {
  if (platform === "linux") {
    const session = process.env.XDG_SESSION_ID ? [process.env.XDG_SESSION_ID] : [];
    return commandOutput("loginctl", ["show-session", ...session, "-p", "LockedHint"], LOCK_PROBE_TIMEOUT_MS).includes(
      "LockedHint=yes",
    );
  }
  if (platform === "darwin") {
    return commandOutput("ioreg", ["-n", "Root", "-d1"], LOCK_PROBE_TIMEOUT_MS).includes("CGSSessionScreenIsLocked");
  }
  return false;
}

/**
 * Linux: loginctl reports LockedHint=yes for the session; the sensor needs XDG_SESSION_ID in the environment, because
 * without it loginctl is asked without a session. macOS: ioreg lists CGSSessionScreenIsLocked while the screen is
 * locked. Other platforms and failed probes report unlocked. The answer is reused for LOCK_CACHE_MS.
 */
export function isScreenLocked(platform: NodeJS.Platform = process.platform): boolean {
  const now = Date.now();
  if (lockCache && lockCache.platform === platform && now - lockCache.at < LOCK_CACHE_MS) return lockCache.locked;
  const locked = probeScreenLocked(platform);
  lockCache = { platform, at: now, locked };
  return locked;
}

/** True when the shell command exits with status 0. */
export function presenceCommandOk(command: string): boolean {
  const result = spawnSync("sh", ["-c", command], { stdio: "ignore", timeout: COMMAND_TIMEOUT_MS });
  return result.status === 0;
}
