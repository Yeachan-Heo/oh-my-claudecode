/**
 * Marker written after a spoken request reaches a pane. The prompt hook of the session in that pane reads it
 * (scripts/lib/voice-pending.mjs). Each pane has its own marker, so a prompt in another session cannot take it.
 */

import { mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { getGlobalOmcStateRoot } from "../utils/paths.js";

/** The marker of a pane: `%7` has `voice-pending-_7.json`. The hook builds the same name from its own pane id. */
export function voicePendingPath(paneId: string): string {
  return join(getGlobalOmcStateRoot(), `voice-pending-${paneId.replace(/[^A-Za-z0-9]/g, "_")}.json`);
}

export function writeVoicePending(paneId: string, now: number): void {
  const path = voicePendingPath(paneId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ createdAt: now }), { mode: 0o600 });
}
