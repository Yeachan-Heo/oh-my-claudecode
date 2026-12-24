/**
 * Marker written after a spoken request reaches a pane. No reader exists in this
 * change: the hook that reads the marker (scripts/lib/voice-pending.mjs) lands with the spoken-request note, later in the chain.
 */

import { mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { getGlobalOmcStateRoot } from "../utils/paths.js";

export function voicePendingPath(): string {
  return join(getGlobalOmcStateRoot(), "voice-pending.json");
}

export function writeVoicePending(now: number): void {
  const path = voicePendingPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ createdAt: now }), { mode: 0o600 });
}
