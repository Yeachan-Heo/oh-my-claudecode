/**
 * The `voice` section of .omc-config.json in the Claude config directory.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { getClaudeConfigDir } from "../utils/config-dir.js";
function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
 * The `voice` section; an absent file or section reads as empty. A section that is not an object, or a voiceId that is
 * not a string, is an error: a misspelt setting must not fall back to the default voice without a word.
 */
export function readVoiceConfig() {
    const path = join(getClaudeConfigDir(), ".omc-config.json");
    if (!existsSync(path))
        return {};
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!isPlainObject(parsed))
        throw new Error(`${path} must contain a JSON object`);
    if (parsed.voice === undefined)
        return {};
    if (!isPlainObject(parsed.voice))
        throw new Error(`${path}: "voice" must be a JSON object`);
    if (parsed.voice.voiceId !== undefined && typeof parsed.voice.voiceId !== "string") {
        throw new Error(`${path}: "voice.voiceId" must be a string`);
    }
    return parsed.voice;
}
