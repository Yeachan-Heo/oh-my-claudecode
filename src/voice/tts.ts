/**
 * Text-to-speech engine for the local voice conversation.
 *
 * OMC_VOICE_TTS_CMD is the argv template that speaks a reply (no shell): `{text_path}` and
 * `{voice}` are replaced inside each token after the template is split, so a voice name or a path
 * with spaces stays one argument. A speak template with `{audio_path}` is refused.
 * OMC_VOICE_TTS_WAV_CMD is the same kind of template for a file render (a Telegram voice note): it
 * must contain `{audio_path}`, the WAV file it writes. Without a template the platform engine is
 * used: `say` on macOS, `espeak-ng` on Linux, in speak form or in file form.
 *
 * The engine runs with an environment that has no OMC variables and no
 * credentials (names ending in _API_KEY, _TOKEN, _SECRET or _PASSWORD).
 * The argv template and the environment rules follow hermes-agent
 * apps/docs/content/en/user-guide/features/tts.md (MIT).
 */

import { spawn, spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, resolve } from "path";
import { randomUUID } from "crypto";
import { getGlobalOmcStateRoot } from "../utils/paths.js";
import { getProcessStartIdentitySync } from "../platform/process-utils.js";

export interface TtsOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Voice id or name passed to the engine; empty means the engine default. */
  voice?: string;
}

const SPEAKER_PID_FILE = "voice-speaker.pid";
const SPOKEN_TEXT_NAME = /^voice-speech-[0-9a-f-]+\.txt$/;
/** A stop of the taskkill call that is bounded, so a stuck call cannot hold a hook. */
const TASKKILL_TIMEOUT_MS = 5000;

/**
 * Runs in a detached node process: starts the engine. Once the engine has ended it
 * removes the text file and, when the speaker record still names this process, the record.
 */
const RUNNER_SCRIPT = `
const { spawn } = require("child_process");
const { readFileSync, unlinkSync } = require("fs");
const [pidPath, textPath, cmd, ...args] = process.argv.slice(1);
const cleanup = () => {
  try { unlinkSync(textPath); } catch {}
  try {
    if (readFileSync(pidPath, "utf8").split("\\n")[0] === String(process.pid)) unlinkSync(pidPath);
  } catch {}
};
const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
child.on("error", () => { cleanup(); process.exit(1); });
child.on("exit", (code) => { cleanup(); process.exit(code ?? 1); });
`;

/** A WAV render that runs longer than this is ended and rejected, so a hung engine cannot hold its caller. */
const ENGINE_TIMEOUT_MS = 60_000;

const SECRET_SUFFIX = /(_API_KEY|_TOKEN|_SECRET|_PASSWORD)$/;

/** Environment for the engine: no OMC_* variables and no credential-looking names. */
export function engineEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name.startsWith("OMC_") || SECRET_SUFFIX.test(name)) continue;
    out[name] = value;
  }
  return out;
}

/** Splits an argv template on whitespace; single and double quotes group a token. */
export function splitArgv(template: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let inToken = false;
  for (const ch of template) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) tokens.push(current);
      current = "";
      inToken = false;
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (quote) throw new Error("OMC_VOICE_TTS_CMD has an unclosed quote");
  if (inToken) tokens.push(current);
  return tokens;
}

function fill(token: string, values: Record<string, string>): string {
  return token.replace(/\{(text_path|audio_path|voice)\}/g, (_, key: string) => values[key] ?? "");
}

/**
 * The argv template of the speech engine: the configured one, else the platform engine. `synth` selects the engine's
 * form that writes a WAV file to {audio_path} instead of speaking.
 */
function engineTemplate(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, voice: string, synth = false): string[] {
  const configured = (synth ? env.OMC_VOICE_TTS_WAV_CMD : env.OMC_VOICE_TTS_CMD)?.trim();
  if (configured) return splitArgv(configured);
  const voiceArgs = voice ? ["-v", "{voice}"] : [];
  if (platform === "darwin") {
    return synth
      ? ["say", ...voiceArgs, "-f", "{text_path}", "-o", "{audio_path}", "--data-format=LEI16@22050"]
      : ["say", ...voiceArgs, "-f", "{text_path}"];
  }
  if (platform === "linux") {
    return synth
      ? ["espeak-ng", ...voiceArgs, "-f", "{text_path}", "-w", "{audio_path}"]
      : ["espeak-ng", ...voiceArgs, "-f", "{text_path}"];
  }
  throw new Error(`no default voice engine on ${platform}; set ${synth ? "OMC_VOICE_TTS_WAV_CMD" : "OMC_VOICE_TTS_CMD"}`);
}

function speakerPidPath(): string {
  return join(getGlobalOmcStateRoot(), SPEAKER_PID_FILE);
}

interface SpeakerRecord {
  pid: number;
  startIdentity: string;
  textPath: string;
}

/**
 * The text file a speech writes: a voice-speech-<uuid>.txt file directly in the state directory. The record is read from
 * disk, so its text path is checked before stopSpeaking deletes it.
 */
function isSpokenTextPath(path: string): boolean {
  return resolve(dirname(path)) === resolve(getGlobalOmcStateRoot()) && SPOKEN_TEXT_NAME.test(basename(path));
}

/** The record is three lines: the runner's pid, its start identity, and the text file it speaks. */
function readSpeaker(): SpeakerRecord | null {
  const path = speakerPidPath();
  if (!existsSync(path)) return null;
  const [pidText = "", identity = "", textPath = ""] = readFileSync(path, "utf8").split("\n");
  const pid = Number.parseInt(pidText, 10);
  const startIdentity = identity.trim();
  return Number.isInteger(pid) && pid > 0 && startIdentity !== "" && isSpokenTextPath(textPath)
    ? { pid, startIdentity, textPath }
    : null;
}

/**
 * Ends the speech's process tree. A pid is signalled only while its process still has the start identity recorded
 * for it: a pid that was reused belongs to another process, whose tree must not be ended. On Windows there is no
 * process group, so taskkill /T ends the runner and the engine it started.
 */
function signalSpeaker(speaker: SpeakerRecord): boolean {
  if (getProcessStartIdentitySync(speaker.pid) !== speaker.startIdentity) return false;
  if (process.platform === "win32") {
    return (
      spawnSync("taskkill", ["/PID", String(speaker.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: TASKKILL_TIMEOUT_MS,
      }).status === 0
    );
  }
  try {
    process.kill(-speaker.pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

/**
 * Stops the speech started by speak(). The runner leads its own process group on POSIX, so the group is signalled.
 * The spoken text file is removed here too: a runner that is signalled or killed never reaches its own cleanup.
 */
export function stopSpeaking(): boolean {
  const speaker = readSpeaker();
  rmSync(speakerPidPath(), { force: true });
  if (speaker === null) return false;
  const stopped = signalSpeaker(speaker);
  try {
    rmSync(speaker.textPath, { force: true });
  } catch {
    // Best effort: on Windows the engine may still hold the file open for a moment after it is signalled.
  }
  return stopped;
}

/**
 * Speaks the text in a detached process and records its pid and start identity in the state
 * directory. A speech already running is stopped first. Returns the pid, or null when there is
 * nothing to say.
 *
 * Cost: on Windows every start-identity lookup runs powershell, which takes a few hundred milliseconds to 3 seconds, and
 * speak() does up to two of them when it stops a running speech. A caller in a hook must not wait for this on the hook's
 * own budget; a failed engine start is not reported (the runner exits and the speech is silent).
 */
export function speak(text: string, options: TtsOptions = {}): number | null {
  if (text.trim() === "") return null;
  const env = options.env ?? process.env;
  const voice = options.voice ?? "";
  const template = engineTemplate(env, options.platform ?? process.platform, voice);
  // A file render fills {audio_path}; a speak template with it would speak with an empty path.
  if (template.some((token) => token.includes("{audio_path}"))) {
    throw new Error("OMC_VOICE_TTS_CMD has {audio_path}, which only a voice note fills in: move that template to OMC_VOICE_TTS_WAV_CMD");
  }
  stopSpeaking();

  const stateRoot = getGlobalOmcStateRoot();
  mkdirSync(stateRoot, { recursive: true });
  const textPath = join(stateRoot, `voice-speech-${randomUUID()}.txt`);
  writeFileSync(textPath, text, { mode: 0o600 });
  const [cmd, ...args] = template.map((token) => fill(token, { text_path: textPath, voice }));
  const child = spawn(process.execPath, ["-e", RUNNER_SCRIPT, speakerPidPath(), textPath, cmd, ...args], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: engineEnv(env),
  });
  // A spawn that fails asynchronously emits 'error' with no pid. The listener keeps that event from becoming an uncaught
  // exception in the host process; the failure is reported by the check below.
  child.on("error", () => {});
  child.unref();
  if (child.pid === undefined) {
    rmSync(textPath, { force: true });
    throw new Error("could not start the speech process");
  }
  // Without a start identity the runner cannot be told apart from a reused pid later, so no record is written
  // and the speech cannot be stopped by a later reply.
  const startIdentity = getProcessStartIdentitySync(child.pid);
  if (startIdentity !== null) writeFileSync(speakerPidPath(), `${child.pid}\n${startIdentity}\n${textPath}\n`, { mode: 0o600 });
  return child.pid;
}

/**
 * Renders the text to a WAV file at wavPath with the engine and resolves once the engine has exited 0 and written the
 * file. The engine reads the text from a temporary directory, which is removed when the engine ends. The engine is ended
 * and the promise rejected after ENGINE_TIMEOUT_MS; a template without {audio_path} is rejected before the engine runs.
 */
export function synthesizeToFile(text: string, wavPath: string, options: TtsOptions = {}): Promise<void> {
  if (text.trim() === "") return Promise.reject(new Error("nothing to synthesize: the text is empty"));
  const env = options.env ?? process.env;
  let template: string[];
  try {
    template = engineTemplate(env, options.platform ?? process.platform, options.voice ?? "", true);
  } catch (error) {
    return Promise.reject(error);
  }
  // Checked before the engine runs: a template without {audio_path} would play the speech on this machine and then fail.
  if (!template.some((token) => token.includes("{audio_path}"))) {
    return Promise.reject(new Error("OMC_VOICE_TTS_WAV_CMD has no {audio_path}, so it cannot write the WAV file a voice note needs"));
  }
  const workDir = mkdtempSync(join(tmpdir(), "omc-tts-"));
  const textPath = join(workDir, "text.txt");
  writeFileSync(textPath, text, { mode: 0o600 });
  const [cmd, ...args] = template.map((token) =>
    fill(token, { text_path: textPath, audio_path: wavPath, voice: options.voice ?? "" }),
  );

  return new Promise((resolve, reject) => {
    const cleanup = () => rmSync(workDir, { recursive: true, force: true });
    const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true, env: engineEnv(env) });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      cleanup();
      reject(new Error(`voice engine ${cmd} passed the time limit of ${ENGINE_TIMEOUT_MS} ms`));
    }, ENGINE_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      cleanup();
      reject(new Error(`voice engine ${cmd} failed to start: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      cleanup();
      if (code !== 0) return reject(new Error(`voice engine ${cmd} ended with exit code ${code}`));
      if (!existsSync(wavPath)) return reject(new Error(`voice engine ${cmd} did not write ${wavPath}`));
      resolve();
    });
  });
}

/**
 * Human-readable engine command for `omc voice status`. `none` when the platform has no default engine or the template
 * cannot be read (an unclosed quote). It does not check that the engine is installed on PATH.
 */
export function describeEngine(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  try {
    return engineTemplate(env, platform, "").join(" ");
  } catch {
    return "none (set OMC_VOICE_TTS_CMD)";
  }
}
