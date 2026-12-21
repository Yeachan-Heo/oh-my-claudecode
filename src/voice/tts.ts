/**
 * Text-to-speech engine for the local voice conversation.
 *
 * OMC_VOICE_TTS_CMD is an argv template (no shell): `{text_path}` and `{voice}`
 * are replaced inside each token after the template is split, so a voice name
 * or a path with spaces stays one argument. Without the template the platform
 * engine is used: `say` on macOS, `espeak-ng` on Linux.
 *
 * The engine runs with an environment that has no OMC variables and no
 * credentials (a name with a credential word such as KEY, TOKEN, SECRET or
 * PASSWORD as an underscore-delimited segment).
 * The argv template and the environment rules follow hermes-agent
 * apps/docs/content/en/user-guide/features/tts.md (MIT).
 */

import { spawn, spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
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
const SPEAKER_LOCK_FILE = "voice-speaker.lock";
const SPOKEN_TEXT_NAME = /^voice-speech-[0-9a-f-]+\.txt$/;
/** A stop of the taskkill call that is bounded, so a stuck call cannot hold a hook. */
const TASKKILL_TIMEOUT_MS = 5000;
/** How long a speaker operation waits for another process before it takes over a wedged lock. */
const SPEAKER_LOCK_WAIT_MS = 10_000;
const SPEAKER_LOCK_POLL_MS = 25;
/** A lock older than this belongs to a process that never released it. */
const SPEAKER_LOCK_STALE_MS = 30_000;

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

/**
 * A name with a credential word as an underscore-delimited segment: FOO_API_KEY, GITHUB_TOKEN, DB_PASSWORD,
 * AWS_SECRET_ACCESS_KEY and AWS_ACCESS_KEY_ID. Matching the whole name, not just its suffix, keeps compound
 * credential names such as the AWS key pair out of the engine environment.
 */
const SECRET_NAME = /(^|_)(KEY|KEYS|TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|CREDENTIALS|CREDS)(_|$)/i;

/** Environment for the engine: no OMC_* variables and no credential-looking names. */
export function engineEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name.startsWith("OMC_") || SECRET_NAME.test(name)) continue;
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
  return token.replace(/\{(text_path|voice)\}/g, (_, key: string) => values[key] ?? "");
}

/** The argv template of the speech engine: the configured one, else the platform engine. */
function engineTemplate(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, voice: string): string[] {
  const configured = env.OMC_VOICE_TTS_CMD?.trim();
  if (configured) return splitArgv(configured);
  const voiceArgs = voice ? ["-v", "{voice}"] : [];
  if (platform === "darwin") return ["say", ...voiceArgs, "-f", "{text_path}"];
  if (platform === "linux") return ["espeak-ng", ...voiceArgs, "-f", "{text_path}"];
  throw new Error(`no default voice engine on ${platform}; set OMC_VOICE_TTS_CMD`);
}

function speakerPidPath(): string {
  return join(getGlobalOmcStateRoot(), SPEAKER_PID_FILE);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user; only ESRCH proves it is gone.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** A lock is stale when its holder is gone, or when it outlived any operation that could still be running. */
function isStaleSpeakerLock(path: string): boolean {
  let holder = Number.NaN;
  try {
    holder = Number.parseInt(readFileSync(path, "utf8").trim().split(/\s+/)[0] ?? "", 10);
  } catch {
    return false;
  }
  if (Number.isInteger(holder) && holder > 0 && !isProcessAlive(holder)) return true;
  try {
    return Date.now() - statSync(path).mtimeMs > SPEAKER_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * Takes the lock that serializes speaker operations between OMC processes. Without it, a second speak() that starts
 * while the first is between spawning its runner and writing the record stops nothing and can overlap the audio.
 * The wait is bounded: a lock held past the bound belongs to a wedged process and is taken over.
 */
function acquireSpeakerLock(): () => void {
  const path = join(getGlobalOmcStateRoot(), SPEAKER_LOCK_FILE);
  const owner = `${process.pid} ${randomUUID()}`;
  const deadline = Date.now() + SPEAKER_LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(path, `${owner}\n`, { flag: "wx", mode: 0o600 });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          // Only the owner removes the lock: a lock taken over after the wait belongs to another process.
          if (readFileSync(path, "utf8").trim() === owner) rmSync(path, { force: true });
        } catch {
          // The lock is already gone; another owner's lock must not be deleted.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (isStaleSpeakerLock(path) || Date.now() >= deadline) {
      rmSync(path, { force: true });
      continue;
    }
    sleepSync(SPEAKER_LOCK_POLL_MS);
  }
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
  if (!existsSync(getGlobalOmcStateRoot())) return false;
  const release = acquireSpeakerLock();
  try {
    return stopSpeakingLocked();
  } finally {
    release();
  }
}

/** The body of stopSpeaking, called with the speaker lock held. */
function stopSpeakingLocked(): boolean {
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
 * speak() does up to two of them when it stops a running speech. A concurrent speak() in another OMC process is waited
 * for through the speaker lock, so a caller can also wait for that process's stop and start. A caller in a hook must not
 * wait for this on the hook's own budget; a failed engine start is not reported (the runner exits and the speech is
 * silent).
 */
export function speak(text: string, options: TtsOptions = {}): number | null {
  if (text.trim() === "") return null;
  const env = options.env ?? process.env;
  const voice = options.voice ?? "";
  const template = engineTemplate(env, options.platform ?? process.platform, voice);

  const stateRoot = getGlobalOmcStateRoot();
  mkdirSync(stateRoot, { recursive: true });
  // The lock is held across the stop, the spawn and the record write: a concurrent speak() waits here and then stops
  // this speech, instead of missing the record while the start-identity lookup runs.
  const release = acquireSpeakerLock();
  try {
    stopSpeakingLocked();
    const textPath = join(stateRoot, `voice-speech-${randomUUID()}.txt`);
    writeFileSync(textPath, text, { mode: 0o600 });
    const [cmd, ...args] = template.map((token) => fill(token, { text_path: textPath, voice }));
    const child = spawn(process.execPath, ["-e", RUNNER_SCRIPT, speakerPidPath(), textPath, cmd, ...args], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: engineEnv(env),
    });
    // A spawn that fails asynchronously emits 'error' with no pid. The listener keeps that event from becoming an
    // uncaught exception in the host process; the failure is reported by the check below.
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
  } finally {
    release();
  }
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
