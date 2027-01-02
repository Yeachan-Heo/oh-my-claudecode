/**
 * Speech-to-text for one recorded utterance.
 *
 * OMC_VOICE_STT_CMD is an argv template (no shell) with `{audio_path}`; the
 * recognizer prints the text on stdout. OMC_VOICE_STT_URL is an endpoint
 * compatible with OpenAI's /v1/audio/transcriptions; OMC_VOICE_STT_KEY is sent
 * as a bearer token and never printed or put in arguments. The language sent to
 * the endpoint is the option, else OMC_VOICE_LANG, else en.
 */

import { spawn } from "child_process";
import { accessSync, closeSync, constants as fsConstants, existsSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { basename, delimiter, dirname, extname, join, resolve } from "path";
import { externalLlmDisabledIn } from "../../scripts/lib/external-llm.mjs";
import { isLoopbackJevEndpoint } from "../../scripts/lib/jev-endpoint.mjs";
import { writeOrigin } from "../lib/write-origin.js";
import { killProcessTreeSync } from "../platform/process-utils.js";
import { validateServiceUrl } from "../utils/ssrf-guard.js";
import { engineEnv, splitArgv } from "./tts.js";

export interface TranscribeOptions {
  env?: NodeJS.ProcessEnv;
  /** The folders whose project config can set disableExternalLLM. By default the directory of the session, that of the process and CLAUDE_PROJECT_DIR. */
  projectDirs?: Array<string | undefined>;
  /** The recording belongs to an off-record session: it is not sent to a remote OMC_VOICE_STT_URL. The caller knows the session. */
  offRecord?: boolean;
  lang?: string;
  timeoutMs?: number;
}

export interface Transcript {
  /** Empty when nothing was said or the recognizer produced a silence phrase. */
  text: string;
  /** Set when the transcript file was over the output limit: `text` holds only its first part. */
  truncated?: true;
}

export const TRANSCRIBE_TIMEOUT_MS = 60_000;

/** The code of the error `transcribe` throws when the switch keeps the recording on this machine. */
const EXTERNAL_DISABLED_CODE = "EXTERNAL_LLM_DISABLED";

/** `directory` and every folder above it, so a subfolder has the config of its repository. Where one of them is a link, its target and the folders above that too. */
function configFolders(directory: string | undefined): string[] {
  const withParents = (folder: string): string[] => (dirname(folder) === folder ? [folder] : [folder, ...withParents(dirname(folder))]);
  if (!directory) return [];
  const named = withParents(resolve(directory));
  // `directory` itself is asked too: the system follows a link before a `..` after it, resolve() does not.
  const real = [directory, ...named].filter((folder) => existsSync(folder)).flatMap((folder) => withParents(realpathSync.native(folder)));
  return [...new Set([...named, ...real])];
}

/** Largest recognizer output, in bytes, that is kept: stdout is stopped beyond it, and a transcript file is cut to it. */
const STT_OUTPUT_MAX_BYTES = 64 * 1024;
/** Largest endpoint response, in bytes, that is read. */
const STT_RESPONSE_MAX_BYTES = 256 * 1024;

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
    const template = splitArgv(command, "OMC_VOICE_STT_CMD");
    // Checked before the recognizer runs: without the placeholder it would never get the recording.
    if (!template.some((token) => token.includes("{audio_path}"))) {
      throw new Error("OMC_VOICE_STT_CMD has no {audio_path}, so the recognizer would not get the recording");
    }
    const [cmd, ...args] = template.map((token) => token.replaceAll("{audio_path}", () => audioPath));
    return { text: dropSilence(await runCommand(cmd, args, engineEnv(env), timeoutMs)) };
  }
  const url = sttUrl(env);
  if (url) {
    const check = validateServiceUrl(url, { allowLoopbackHttp: true });
    if (!check.allowed) throw new Error(`OMC_VOICE_STT_URL ${check.reason}`);
    // The config files are read on each call: a long-running process must see a switch that was set after its start.
    if (!isLoopbackJevEndpoint(url) && externalLlmDisabledIn((options.projectDirs ?? [writeOrigin(), process.cwd(), env.CLAUDE_PROJECT_DIR]).flatMap(configFolders), env)) {
      const message = "disableExternalLLM is set, so the recording is not sent to OMC_VOICE_STT_URL";
      throw Object.assign(new Error(message), { code: EXTERNAL_DISABLED_CODE });
    }
    if (options.offRecord && !isLoopbackJevEndpoint(url)) {
      throw new Error("this session is off-record, so the recording is not sent to OMC_VOICE_STT_URL");
    }
    const lang = options.lang ?? (env.OMC_VOICE_LANG?.trim() || "en");
    return { text: dropSilence(await postAudio(url, audioPath, env, lang, timeoutMs)) };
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
  const attempts: Array<(timeoutMs: number) => Promise<Transcript>> = [];
  if (sttCommand(env) || sttUrl(env)) {
    attempts.push((timeoutMs) => transcribe(audioPath, { ...options, env, lang, timeoutMs }));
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
      const transcript = await attempt(remaining);
      if (transcript.text !== "") return transcript;
      empty += 1;
      failures.push("a speech recognizer returned no text");
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (empty === attempts.length) return { text: "" };
  throw new Error(failures.join("; "));
}

/** The first STT_OUTPUT_MAX_BYTES bytes of a transcript file, cut back to a whole UTF-8 character. The rest is not read. */
function readTranscript(file: string, size: number): Transcript {
  const length = Math.min(size, STT_OUTPUT_MAX_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, "r");
  try {
    let filled = 0;
    while (filled < length) {
      const read = readSync(fd, buffer, filled, length - filled, filled);
      if (read === 0) break;
      filled += read;
    }
    const text = dropSilence(wholeUtf8(buffer.subarray(0, filled)).toString("utf8"));
    return size > STT_OUTPUT_MAX_BYTES ? { text, truncated: true } : { text };
  } finally {
    closeSync(fd);
  }
}

/** The bytes without an incomplete character at the end, so a cut never leaves a broken UTF-8 sequence. */
function wholeUtf8(bytes: Buffer): Buffer {
  for (let i = bytes.length - 1; i >= Math.max(0, bytes.length - 4); i -= 1) {
    if ((bytes[i] & 0xc0) === 0x80) continue; // a continuation byte: the lead byte is before it
    const width = bytes[i] >= 0xf0 ? 4 : bytes[i] >= 0xe0 ? 3 : bytes[i] >= 0xc0 ? 2 : 1;
    return bytes.length - i >= width ? bytes : bytes.subarray(0, i);
  }
  return bytes;
}

/** One local recognizer on one file: it runs in an empty scratch directory, and its transcript is the file it writes there. */
async function runLocal(
  bin: string,
  recognizer: (typeof LOCAL_RECOGNIZERS)[number],
  audioPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<Transcript> {
  const outDir = mkdtempSync(join(tmpdir(), "omc-stt-"));
  try {
    await runCommand(bin, recognizer.argv(audioPath, outDir), engineEnv(env), timeoutMs, outDir);
    const transcript = join(outDir, `${basename(audioPath, extname(audioPath))}.txt`);
    let size: number;
    try {
      size = statSync(transcript).size;
    } catch {
      throw new Error(`speech recognizer ${recognizer.name} wrote no transcript`);
    }
    return readTranscript(transcript, size);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/** With `outputDir` the recognizer writes its transcript there: it runs in that directory, and its stdout is not read. */
function runCommand(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  outputDir?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    // On POSIX the recognizer leads its own process group, so a stop signals every process it started.
    const child = spawn(cmd, args, {
      env,
      cwd: outputDir,
      stdio: ["ignore", outputDir === undefined ? "pipe" : "ignore", "ignore"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const stop = () => {
      if (child.pid !== undefined) killProcessTreeSync(child.pid, "SIGKILL");
      child.stdout?.destroy();
    };
    const finish = (error: Error | null, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value ?? "");
    };
    const timer = setTimeout(() => {
      stop();
      finish(new Error(`speech recognizer ${cmd} passed the time limit of ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > STT_OUTPUT_MAX_BYTES) {
        stop();
        finish(new Error(`speech recognizer ${cmd} printed more than ${STT_OUTPUT_MAX_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", (error) => finish(new Error(`speech recognizer ${cmd} failed to start: ${error.message}`)));
    child.on("close", (code) => {
      if (code !== 0) finish(new Error(`speech recognizer ${cmd} ended with exit code ${code}`));
      else finish(null, Buffer.concat(chunks).toString("utf8").trim());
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
    // A redirect is refused: the recording must go only to the address that was checked.
    response = await fetch(url, { method: "POST", body: form, headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error(`speech recognition endpoint passed the time limit of ${timeoutMs} ms`);
    }
    throw new Error("speech recognition endpoint is unreachable");
  }
  if (!response.ok) throw new Error(`speech recognition endpoint answered HTTP ${response.status}`);
  const text = await readResponseText(response, timeoutMs);
  let body: { text?: unknown };
  try {
    body = JSON.parse(text) as { text?: unknown };
  } catch {
    throw new Error("speech recognition endpoint returned no text");
  }
  if (typeof body.text !== "string") throw new Error("speech recognition endpoint returned no text");
  return body.text;
}

/** Reads the response body up to STT_RESPONSE_MAX_BYTES; the fetch time limit also covers this read. */
async function readResponseText(response: Response, timeoutMs: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const next = await reader.read().catch((error: unknown) => {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new Error(`speech recognition endpoint passed the time limit of ${timeoutMs} ms`);
      }
      throw new Error("speech recognition endpoint response could not be read");
    });
    if (next.done) break;
    size += next.value.byteLength;
    if (size > STT_RESPONSE_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`speech recognition endpoint answered more than ${STT_RESPONSE_MAX_BYTES} bytes`);
    }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
