/**
 * Speech-to-text for one recorded utterance.
 *
 * OMC_VOICE_STT_CMD is an argv template (no shell) with `{audio_path}`; the
 * recognizer prints the text on stdout. OMC_VOICE_STT_URL is an endpoint
 * compatible with OpenAI's /v1/audio/transcriptions; OMC_VOICE_STT_KEY is sent
 * as a bearer token and never printed or put in arguments.
 */

import { spawn } from "child_process";
import { accessSync, constants as fsConstants, mkdtempSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { basename, delimiter, extname, join } from "path";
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
    return { text: dropSilence(await postAudio(url, audioPath, env, options.lang ?? "en", timeoutMs)) };
  }
  throw new Error("no speech recognizer: set OMC_VOICE_STT_CMD or OMC_VOICE_STT_URL");
}

/**
 * Local recognizers, tried in this order when OMC_VOICE_STT_CMD and OMC_VOICE_STT_URL are both unset. Each one runs in
 * an empty scratch directory with argv (no shell), writes `<file stem>.txt` into that directory, and its transcript is
 * read from there. A recognizer is used only when it is on the PATH. The first run of whisper downloads its default model.
 */
const LOCAL_RECOGNIZERS: ReadonlyArray<{ name: string; argv: (audioPath: string, outDir: string) => string[] }> = [
  {
    name: "parakeet-mlx",
    argv: (audioPath, outDir) => [audioPath, "--output-format", "txt", "--output-dir", outDir],
  },
  {
    name: "whisper",
    argv: (audioPath, outDir) => [audioPath, "--output_format", "txt", "--output_dir", outDir],
  },
];

/** The PATH of `env`, whatever the case of its key (Windows keys are often `Path`). */
function pathValue(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  return key === undefined ? "" : (env[key] ?? "");
}

/**
 * The file names an executable `name` may have. On Windows the PATHEXT extensions that spawn can run directly (.com and
 * .exe) are tried; a .cmd or .bat wrapper is not, since it needs a shell.
 */
function executableNames(name: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== "win32") return [name];
  const extensions = (env.PATHEXT ?? ".COM;.EXE").split(";").map((ext) => ext.toLowerCase());
  return [name, ...[".com", ".exe"].filter((ext) => extensions.includes(ext)).map((ext) => `${name}${ext}`)];
}

/** The first executable file called `name` on the PATH of `env`, or undefined. */
function findExecutable(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of pathValue(env).split(delimiter)) {
    if (!dir) continue;
    for (const fileName of executableNames(name, env)) {
      const candidate = join(dir, fileName);
      try {
        if (statSync(candidate).isFile()) {
          accessSync(candidate, fsConstants.X_OK);
          return candidate;
        }
      } catch {
        // Not this file: try the next one.
      }
    }
  }
  return undefined;
}

export interface QueueOptions extends TranscribeOptions {
  /** Files over this many bytes are refused before any recognizer runs. */
  maxBytes?: number;
  /** Epoch milliseconds: no recognizer starts after it, and a running one is stopped at it. */
  deadlineAt?: number;
  /** The clock of the deadline, in epoch milliseconds. Tests inject one; the default is Date.now. */
  now?: () => number;
}

/**
 * Transcribe one file with the first recognizer that produces text: the configured one (OMC_VOICE_STT_CMD or
 * OMC_VOICE_STT_URL) first, then the local recognizers found on the PATH. A recognizer that fails or prints no text
 * hands the file to the next one; the deadline ends the queue. Returns empty text only when every recognizer returned
 * empty; otherwise throws with every failure.
 */
export async function transcribeQueued(audioPath: string, options: QueueOptions = {}): Promise<Transcript> {
  const env = options.env ?? process.env;
  const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;
  const now = options.now ?? Date.now;
  const deadlineAt = options.deadlineAt ?? now() + TRANSCRIBE_TIMEOUT_MS;
  if (statSync(audioPath).size > maxBytes) throw new Error("file is larger than OMC_MEDIA_MAX_BYTES");

  const lang = options.lang ?? (env.OMC_VOICE_LANG?.trim() || "en");
  const attempts: Array<(timeoutMs: number) => Promise<string>> = [];
  if (sttCommand(env) || sttUrl(env)) {
    attempts.push(async (timeoutMs) => (await transcribe(audioPath, { ...options, env, lang, timeoutMs })).text);
  }
  for (const recognizer of LOCAL_RECOGNIZERS) {
    const bin = findExecutable(recognizer.name, env);
    if (bin) attempts.push((timeoutMs) => runLocal(bin, recognizer, audioPath, env, timeoutMs));
  }
  if (attempts.length === 0) {
    throw new Error("no speech recognizer: set OMC_VOICE_STT_CMD or OMC_VOICE_STT_URL, or install parakeet-mlx or whisper");
  }

  // An empty transcript is a failed attempt: the next recognizer gets the file. Empty text is returned only when every
  // attempt came back empty.
  const failures: string[] = [];
  let empty = 0;
  for (const attempt of attempts) {
    const remaining = deadlineAt - now();
    if (remaining <= 0) {
      failures.push("deadline reached");
      break;
    }
    try {
      const text = await attempt(remaining);
      if (text !== "") return { text };
      empty += 1;
      failures.push("a speech recognizer returned no text");
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (empty === attempts.length) return { text: "" };
  throw new Error(failures.join("; "));
}

/** One local recognizer on one file: it runs in an empty scratch directory, and its transcript is the file it writes there. */
async function runLocal(
  bin: string,
  recognizer: (typeof LOCAL_RECOGNIZERS)[number],
  audioPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), "omc-stt-"));
  try {
    await runCommand(bin, recognizer.argv(audioPath, outDir), engineEnv(env), timeoutMs, outDir);
    const transcript = join(outDir, `${basename(audioPath, extname(audioPath))}.txt`);
    let text: string;
    try {
      text = readFileSync(transcript, "utf8");
    } catch {
      throw new Error(`speech recognizer ${recognizer.name} wrote no transcript`);
    }
    return dropSilence(text);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

function runCommand(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  cwd?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, cwd, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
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
