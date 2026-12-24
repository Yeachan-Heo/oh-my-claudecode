/**
 * The `voice` section of .omc-config.json in the Claude config directory.
 * An existing file is replaced with atomicReplaceUserFileSync, so a symbolic link to the file (a dotfiles repo, for
 * example) and its mode survive the write. Other keys are kept as they are.
 */

import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { atomicReplaceUserFileSync, atomicWriteFileSync, type UserFileSnapshot } from "../lib/atomic-write.js";
import { getClaudeConfigDir } from "../utils/config-dir.js";

export function voiceConfigPath(): string {
  return join(getClaudeConfigDir(), ".omc-config.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The file's content and its identity, taken from the same open descriptor. Null when the file does not exist. */
function readConfigFile(): { config: Record<string, unknown>; snapshot: UserFileSnapshot | null } {
  const path = voiceConfigPath();
  if (!existsSync(path)) return { config: {}, snapshot: null };
  const fd = openSync(path, "r");
  let text: string;
  let snapshot: UserFileSnapshot;
  try {
    const stats = fstatSync(fd, { bigint: true });
    snapshot = { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs };
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const parsed: unknown = JSON.parse(text);
  if (!isPlainObject(parsed)) throw new Error(`${path} must contain a JSON object`);
  return { config: parsed, snapshot };
}

/**
 * The `voice` section; an absent file or section reads as empty. A section that is not an object, or a voiceId that is
 * not a string, is an error: a misspelt setting must not fall back to the default voice without a word.
 */
export function readVoiceConfig(): Record<string, unknown> {
  const path = voiceConfigPath();
  const voice = readConfigFile().config.voice;
  if (voice === undefined) return {};
  if (!isPlainObject(voice)) throw new Error(`${path}: "voice" must be a JSON object`);
  if (voice.voiceId !== undefined && typeof voice.voiceId !== "string") {
    throw new Error(`${path}: "voice.voiceId" must be a string`);
  }
  return voice;
}

/**
 * Applies `update` to the `voice` section and writes the file. An existing file is replaced only if it still has the
 * identity it had when it was read; a file that was changed or replaced meanwhile makes the write refuse, so nothing is
 * overwritten silently.
 */
export function updateVoiceConfig(update: (voice: Record<string, unknown>) => Record<string, unknown>): void {
  const path = voiceConfigPath();
  const { config, snapshot } = readConfigFile();
  const existingVoice = config.voice;
  if (existingVoice !== undefined && !isPlainObject(existingVoice)) throw new Error(`${path}: "voice" must be a JSON object`);
  const current = existingVoice ?? {};
  config.voice = update({ ...current });
  const text = `${JSON.stringify(config, null, 2)}\n`;
  mkdirSync(dirname(path), { recursive: true });
  if (snapshot === null) atomicWriteFileSync(path, text);
  else atomicReplaceUserFileSync(path, text, snapshot);
}
