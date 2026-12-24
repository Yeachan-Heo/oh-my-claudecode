/**
 * Startup failures of the reply listener. A platform that refuses its credentials at start is
 * recorded, the others keep running (partial), and the daemon exits 1 only when every configured
 * platform failed. Reasons are redacted and capped, so the state file stays small and secret-free.
 */

import { redactTokens } from "./redact.js";

export const MAX_STARTUP_FAILURES = 64;
const MAX_REASON_CODE_POINTS = 512;

/** feishu and x never record a failure: they only keep the daemon up when the other platforms fail. */
export type StartupPlatform = "telegram" | "discord" | "slack" | "feishu" | "x";

export interface StartupFailure {
  platform: StartupPlatform;
  reason: string;
}

/** "ok": nothing failed. "partial": some configured platforms failed. "all-failed": none is left. */
export type StartupVerdict = "ok" | "partial" | "all-failed";

/** Returns the failures with one more entry, redacted and cut to 512 code points; at most 64 entries are kept. */
export function recordStartupFailure(
  failures: readonly StartupFailure[],
  platform: StartupPlatform,
  reason: string,
): StartupFailure[] {
  if (failures.length >= MAX_STARTUP_FAILURES) return [...failures];
  const cut = Array.from(redactTokens(reason)).slice(0, MAX_REASON_CODE_POINTS).join("");
  return [...failures, { platform, reason: cut }];
}

/** Failures of platforms that are not configured do not count. */
export function startupVerdict(
  configured: readonly StartupPlatform[],
  failures: readonly StartupFailure[],
): StartupVerdict {
  if (configured.length === 0) return "ok";
  const failed = new Set(
    failures.map((failure) => failure.platform).filter((platform) => configured.includes(platform)),
  );
  if (failed.size === 0) return "ok";
  return failed.size === configured.length ? "all-failed" : "partial";
}
