/**
 * Marker written after a spoken request reaches a pane. The UserPromptSubmit
 * hook reads it (scripts/lib/voice-pending.mjs) to add a short answer-style note.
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
