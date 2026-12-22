/**
 * Speech-to-text for one recorded utterance.
 *
 * OMC_VOICE_STT_CMD is an argv template (no shell) with `{audio_path}`; the
 * recognizer prints the text on stdout. OMC_VOICE_STT_URL is an endpoint
 * compatible with OpenAI's /v1/audio/transcriptions; OMC_VOICE_STT_KEY is sent
 * as a bearer token and never printed or put in arguments.
 */

import { spawn } from "child_process";
import { readFileSync } from "fs";
import { basename } from "path";
import { engineEnv, splitArgv } from "./tts.js";

export interface TranscribeOptions {
  env?: NodeJS.ProcessEnv;
  lang?: string;
  timeoutMs?: number;
}

export interface Transcript {
  /** Empty when nothing was said or the recognizer produced a silence phrase. */
  text: string;
}

export const TRANSCRIBE_TIMEOUT_MS = 60_000;

/** Phrases recognizers emit for silent or noisy audio. */
const SILENCE_PHRASES = new Set(["thank you", "thanks for watching"]);

export function normalizePhrase(text: string): string {
  return text.trim().toLowerCase().replace(/[.!?]+$/, "").replace(/\s+/g, " ");
}

function dropSilence(text: string): string {
  const trimmed = text.trim();
  return SILENCE_PHRASES.has(normalizePhrase(trimmed)) ? "" : trimmed;
}

function sttCommand(env: NodeJS.ProcessEnv): string {
  return env.OMC_VOICE_STT_CMD?.trim() ?? "";
}

function sttUrl(env: NodeJS.ProcessEnv): string {
  return env.OMC_VOICE_STT_URL?.trim() ?? "";
}

export async function transcribe(audioPath: string, options: TranscribeOptions = {}): Promise<Transcript> {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? TRANSCRIBE_TIMEOUT_MS;
  const command = sttCommand(env);
  if (command) {
    const [cmd, ...args] = splitArgv(command).map((token) => token.replace("{audio_path}", audioPath));
    return { text: dropSilence(await runCommand(cmd, args, engineEnv(env), timeoutMs)) };
  }
  const url = sttUrl(env);
  if (url) {
    const lang = options.lang ?? (env.OMC_VOICE_LANG?.trim() || "en");
    return { text: dropSilence(await postAudio(url, audioPath, env, lang, timeoutMs)) };
  }
  throw new Error("no speech recognizer: set OMC_VOICE_STT_CMD or OMC_VOICE_STT_URL");
}

function runCommand(cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let output = "";
    let settled = false;
    const finish = (error: Error | null, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value ?? "");
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`speech recognizer ${cmd} passed the time limit of ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("error", (error) => finish(new Error(`speech recognizer ${cmd} failed to start: ${error.message}`)));
    child.on("close", (code) => {
      if (code !== 0) finish(new Error(`speech recognizer ${cmd} ended with exit code ${code}`));
      else finish(null, output.trim());
    });
  });
}

async function postAudio(
  url: string,
  audioPath: string,
  env: NodeJS.ProcessEnv,
  lang: string,
  timeoutMs: number,
): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([readFileSync(audioPath)], { type: "audio/wav" }), basename(audioPath));
  form.append("model", "whisper-1");
  form.append("language", lang);
  const headers: Record<string, string> = {};
  const key = env.OMC_VOICE_STT_KEY?.trim();
  if (key) headers.authorization = `Bearer ${key}`;
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", body: form, headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error(`speech recognition endpoint passed the time limit of ${timeoutMs} ms`);
    }
    throw new Error("speech recognition endpoint is unreachable");
  }
  if (!response.ok) throw new Error(`speech recognition endpoint answered HTTP ${response.status}`);
  const body = (await response.json()) as { text?: unknown };
  if (typeof body.text !== "string") throw new Error("speech recognition endpoint returned no text");
  return body.text;
}
