/**
 * The bearer secret that the agent keeps for its relay connector. It lives in a 0600 file in the OMC state directory,
 * never in .omc-config.json, and is read at send time, so a queued delivery holds only the file path.
 */
import { readFileSync } from "node:fs";
import { getGlobalOmcStatePath } from "../utils/paths.js";
import { writeSecureJson } from "../notifications/platforms/secure-json.js";

/** The agent-side secret file written by `omc relay enroll`. */
export function relaySecretFile(): string {
  return getGlobalOmcStatePath("relay", "secret.json");
}

/** The inbound cursor: the last connector sequence number the agent has handled. */
export function relayCursorFile(): string {
  return getGlobalOmcStatePath("relay", "inbound-cursor.json");
}

export function writeRelaySecret(file: string, secret: string): void {
  writeSecureJson(file, { secret });
}

/** The stored secret, or undefined when the file is missing or does not hold one. */
export function readRelaySecret(file: string = relaySecretFile()): string | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf-8")) as { secret?: unknown };
    return typeof value.secret === "string" && value.secret !== "" ? value.secret : undefined;
  } catch {
    return undefined;
  }
}
