/**
 * The `voice` section of .omc-config.json in the Claude config directory.
 */

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { getClaudeConfigDir } from "../utils/config-dir.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `voice` section; an absent file or a malformed section reads as empty. */
export function readVoiceConfig(): Record<string, unknown> {
  const path = join(getClaudeConfigDir(), ".omc-config.json");
  if (!existsSync(path)) return {};
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isPlainObject(parsed)) throw new Error(`${path} must contain a JSON object`);
  return isPlainObject(parsed.voice) ? parsed.voice : {};
}
