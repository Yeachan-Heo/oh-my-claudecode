/**
 * The `voice` section of .omc-config.json in the Claude config directory.
 * Writes go through atomicWriteFileSync; other keys are kept as they are.
 */

import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { getClaudeConfigDir } from "../utils/config-dir.js";

export function voiceConfigPath(): string {
  return join(getClaudeConfigDir(), ".omc-config.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readConfigFile(): Record<string, unknown> {
  const path = voiceConfigPath();
  if (!existsSync(path)) return {};
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isPlainObject(parsed)) throw new Error(`${path} must contain a JSON object`);
  return parsed;
}

/** The `voice` section; an absent or malformed section reads as empty. */
export function readVoiceConfig(): Record<string, unknown> {
  const voice = readConfigFile().voice;
  return isPlainObject(voice) ? voice : {};
}

/** Applies `update` to the `voice` section and writes the file atomically. */
export function updateVoiceConfig(update: (voice: Record<string, unknown>) => Record<string, unknown>): void {
  const path = voiceConfigPath();
  const config = readConfigFile();
  const current = isPlainObject(config.voice) ? config.voice : {};
  config.voice = update({ ...current });
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}
