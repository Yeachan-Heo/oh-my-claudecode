/**
 * Lists the voices of the speech engine and matches one by id, name or part of a name.
 *
 * OMC_VOICE_LIST_CMD prints one voice per line: `<id><TAB><name>`, or a single
 * word for both. Without it the platform engine is asked: `say -v ?` on macOS,
 * `espeak-ng --voices` on Linux. The matching order follows
 * openclaw docs/plugins/reference/talk-voice.md (MIT).
 */

import { execFile } from "child_process";
import { engineEnv, splitArgv } from "./tts.js";

export interface VoiceEntry {
  id: string;
  name: string;
}

export const DEFAULT_VOICE_LIST_LIMIT = 12;
export const MAX_VOICE_LIST_LIMIT = 50;

const LIST_TIMEOUT_MS = 15_000;

function parseCustomLine(line: string): VoiceEntry | null {
  const text = line.trim();
  if (text === "") return null;
  const tab = text.indexOf("\t");
  if (tab === -1) return { id: text, name: text };
  const id = text.slice(0, tab).trim();
  const name = text.slice(tab + 1).trim();
  return id === "" ? null : { id, name: name || id };
}

/** `say -v ?` prints `Name   locale   # sample`. */
export function parseSayLine(line: string): VoiceEntry | null {
  const match = /^(.+?)\s{2,}\S+\s+#/.exec(line);
  if (!match) return null;
  const name = match[1].trim();
  return name === "" ? null : { id: name, name };
}

/** `espeak-ng --voices` prints columns: Pty Language Age/Gender VoiceName File ... */
export function parseEspeakLine(line: string): VoiceEntry | null {
  const columns = line.trim().split(/\s+/);
  if (columns.length < 5 || columns[0] === "Pty") return null;
  return { id: columns[4], name: columns[3] };
}

function parseDefaultLines(output: string, platform: NodeJS.Platform): VoiceEntry[] {
  const parse = platform === "darwin" ? parseSayLine : parseEspeakLine;
  return output
    .split(/\r?\n/)
    .map((line) => parse(line))
    .filter((entry): entry is VoiceEntry => entry !== null);
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env, timeout: LIST_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error(`voice list command ${command} failed: ${error.message}`));
      else resolve(stdout);
    });
  });
}

/** All voices of the engine, in the order the engine reports them. */
export async function listVoices(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<VoiceEntry[]> {
  const configured = env.OMC_VOICE_LIST_CMD?.trim();
  const childEnv = engineEnv(env);
  if (configured) {
    const [command, ...args] = splitArgv(configured);
    const output = await run(command, args, childEnv);
    return output
      .split(/\r?\n/)
      .map((line) => parseCustomLine(line))
      .filter((entry): entry is VoiceEntry => entry !== null);
  }
  if (platform === "darwin") return parseDefaultLines(await run("say", ["-v", "?"], childEnv), platform);
  if (platform === "linux") return parseDefaultLines(await run("espeak-ng", ["--voices"], childEnv), platform);
  throw new Error(`no default voice list on ${platform}; set OMC_VOICE_LIST_CMD`);
}

/**
 * Picks one voice: an exact id, else an exact name, else the only voice whose
 * id or name contains the query. Throws when nothing or several match.
 */
export function matchVoice(voices: VoiceEntry[], query: string): VoiceEntry {
  const needle = query.trim().toLowerCase();
  if (needle === "") throw new Error("give a voice id, a name or part of a name");
  const exactId = voices.filter((voice) => voice.id.toLowerCase() === needle);
  if (exactId.length === 1) return exactId[0];
  const exactName = voices.filter((voice) => voice.name.toLowerCase() === needle);
  if (exactName.length === 1) return exactName[0];
  const partial = voices.filter(
    (voice) => voice.id.toLowerCase().includes(needle) || voice.name.toLowerCase().includes(needle),
  );
  if (partial.length === 1) return partial[0];
  if (partial.length === 0) throw new Error(`no voice matches "${query}"`);
  const names = partial.map((voice) => voice.id).join(", ");
  throw new Error(`"${query}" matches ${partial.length} voices: ${names}`);
}
