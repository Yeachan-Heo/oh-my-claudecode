/**
 * Presence sensor: whether the screen is locked, and the exit status of a user command that answers the same
 * question. Used by the chat handoff gate; E27b-02 extends it.
 */

import { spawnSync } from "node:child_process";

const COMMAND_TIMEOUT_MS = 5000;

/** Standard output of a command, or "" when it cannot run. */
function commandOutput(file: string, args: string[]): string {
  const result = spawnSync(file, args, { encoding: "utf-8", timeout: COMMAND_TIMEOUT_MS });
  return result.error ? "" : result.stdout;
}

/**
 * Linux: loginctl reports LockedHint=yes for the session. macOS: ioreg lists CGSSessionScreenIsLocked while the
 * screen is locked. Other platforms and failed probes report unlocked.
 */
export function isScreenLocked(platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "linux") {
    const session = process.env.XDG_SESSION_ID ? [process.env.XDG_SESSION_ID] : [];
    return commandOutput("loginctl", ["show-session", ...session, "-p", "LockedHint"]).includes("LockedHint=yes");
  }
  if (platform === "darwin") {
    return commandOutput("ioreg", ["-n", "Root", "-d1"]).includes("CGSSessionScreenIsLocked");
  }
  return false;
}

/** True when the shell command exits with status 0. */
export function presenceCommandOk(command: string): boolean {
  const result = spawnSync("sh", ["-c", command], { stdio: "ignore", timeout: COMMAND_TIMEOUT_MS });
  return result.status === 0;
}
