/**
 * Speaks an assistant reply: the directives (speech-text.ts parseTtsDirectives), the speech text, the length limit
 * (voice.maxLength), then the engine (tts.ts). Called from the Stop hook: the reply is stored always, and spoken only
 * while OMC_VOICE=1. Also called by the `omc voice latest` and `omc voice say` commands.
 *
 * The last reply is kept in the state directory with its hash and the hash of the reply that was read aloud, so
 * `omc voice latest` reads a reply once.
 */

import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { getGlobalOmcStateRoot } from "../utils/paths.js";
import { readVoiceConfig } from "./config.js";
import { cutSpeechText, maxSpeechLength, parseTtsDirectives, speechText } from "./speech-text.js";
import { speak } from "./tts.js";

const LATEST_FILE = "voice-latest.json";

interface LatestReply {
  text: string;
  hash: string;
  /** The hash of the reply that was last read aloud; equal to `hash` once it has been read. */
  spokenHash?: string;
}

function hashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function latestPath(): string {
  return join(getGlobalOmcStateRoot(), LATEST_FILE);
}

function readLatest(): LatestReply | undefined {
  const path = latestPath();
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LatestReply>;
  if (typeof parsed.text !== "string" || typeof parsed.hash !== "string") return undefined;
  return { text: parsed.text, hash: parsed.hash, spokenHash: typeof parsed.spokenHash === "string" ? parsed.spokenHash : undefined };
}

function writeLatest(latest: LatestReply): void {
  mkdirSync(getGlobalOmcStateRoot(), { recursive: true });
  atomicWriteFileSync(latestPath(), `${JSON.stringify(latest)}\n`);
}

/** Stores `message` as the last reply, not yet read aloud. */
export function rememberReply(message: string): void {
  writeLatest({ text: message, hash: hashOf(message) });
}

/** Speaks a reply: directives, speech text and length limit, then the engine. Returns true when speech started. */
async function speakMessage(message: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const lang = env.OMC_VOICE_LANG?.trim() || "en";
  const directives = parseTtsDirectives(message);
  const text = cutSpeechText(await speechText(directives.speech, lang, { env }), maxSpeechLength());
  const voiceId = readVoiceConfig().voiceId;
  const savedVoice = typeof voiceId === "string" ? voiceId : "";
  return speak(text, { env, voice: directives.overrides.voice ?? savedVoice }) !== null;
}

/** Speaks the reply of a Stop hook and stores it as the last reply, read. Returns true when speech started. */
export async function speakReply(message: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  rememberReply(message);
  const started = await speakMessage(message, env);
  // Marked read only while it is still the stored reply: a newer reply may have been stored during the speech.
  if (started && readLatest()?.hash === hashOf(message)) {
    writeLatest({ text: message, hash: hashOf(message), spokenHash: hashOf(message) });
  }
  return started;
}

export type LatestOutcome = "spoken" | "already-read" | "no-reply" | "empty";

/**
 * Reads the last stored reply aloud, unless it was read before. "no-reply" when none is stored; "empty" when the
 * reply has nothing to say (only code or markup).
 */
export async function speakLatest(env: NodeJS.ProcessEnv = process.env): Promise<LatestOutcome> {
  const latest = readLatest();
  if (latest === undefined) return "no-reply";
  if (latest.spokenHash === latest.hash) return "already-read";
  const started = await speakMessage(latest.text, env);
  if (!started) return "empty";
  // Marked read only while it is still the stored reply, as in speakReply.
  if (readLatest()?.hash === latest.hash) writeLatest({ ...latest, spokenHash: latest.hash });
  return "spoken";
}

/** Speaks `text` once, without storing it. Returns true when speech started. */
export function saySpeech(text: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return speakMessage(text, env);
}
