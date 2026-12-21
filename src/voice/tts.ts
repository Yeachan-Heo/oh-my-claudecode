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
const SPEAKER_REAP_LOCK_FILE = "voice-speaker.lock.reap";
const SPOKEN_TEXT_NAME = /^voice-speech-[0-9a-f-]+\.txt$/;
/** A stop of the taskkill call that is bounded, so a stuck call cannot hold a hook. */
const TASKKILL_TIMEOUT_MS = 5000;
/** How long a speaker operation waits for another process before it reports the speaker as busy. */
const SPEAKER_LOCK_WAIT_MS = 10_000;
const SPEAKER_LOCK_POLL_MS = 25;
/** Reaping a stale lock is two syscalls; a competing reaper waits this long for its turn. */
const SPEAKER_REAP_WAIT_MS = 2_000;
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
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      if (readFileSync(pidPath, "utf8").split("\\n")[0] === String(process.pid)) unlinkSync(pidPath);
      return;
    } catch {
      // An engine that fails at once can beat the host to the record write: wait for the record, then remove it.
      if (Date.now() > deadline) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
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

/** A lock is abandoned only when its holder is dead: an old lock can still belong to a live operation. */
function isAbandonedLock(path: string): boolean {
  try {
    const holder = Number.parseInt(readFileSync(path, "utf8").trim().split(/\s+/)[0] ?? "", 10);
    return Number.isInteger(holder) && holder > 0 && !isProcessAlive(holder);
  } catch {
    return false;
  }
}

/** Creates a lock file only when the path is free. */
function tryCreateLock(path: string, owner: string): boolean {
  try {
    writeFileSync(path, `${owner}\n`, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/** Removes a lock only while its content is this owner's: a replacement belongs to another process. */
function releaseLock(path: string, owner: string): void {
  try {
    if (readFileSync(path, "utf8").trim() === owner) rmSync(path, { force: true });
  } catch {
    // The lock is already gone; another owner's lock must not be deleted.
  }
}

/**
 * Removes a stale speaker lock. Reapers are serialized through their own gate, so a stale decision made before another
 * reaper recovered the lock cannot remove the fresh lock that the other reaper has just acquired.
 */
function reapSpeakerLock(path: string): void {
  const gatePath = join(getGlobalOmcStateRoot(), SPEAKER_REAP_LOCK_FILE);
  const owner = `${process.pid} ${randomUUID()}`;
  const deadline = Date.now() + SPEAKER_REAP_WAIT_MS;
  while (!tryCreateLock(gatePath, owner)) {
    if (isAbandonedLock(gatePath)) {
      // A process that died while reaping leaves the gate behind; recover it instead of blocking every stop and start.
      rmSync(gatePath, { force: true });
      continue;
    }
    // Another live process is reaping; the caller retries and re-checks the speaker lock after the gate is released.
    if (Date.now() >= deadline) return;
    sleepSync(SPEAKER_LOCK_POLL_MS);
  }
  try {
    if (isStaleSpeakerLock(path)) rmSync(path, { force: true });
  } finally {
    releaseLock(gatePath, owner);
  }
}

/**
 * Takes the lock that serializes speaker operations between OMC processes. Without it, a second speak() that starts
 * while the first is between spawning its runner and writing the record stops nothing and can overlap the audio.
 * The wait is bounded: an operation that cannot take the lock reports the speaker as busy instead of starting another.
 */
function acquireSpeakerLock(): () => void {
  const path = join(getGlobalOmcStateRoot(), SPEAKER_LOCK_FILE);
  const owner = `${process.pid} ${randomUUID()}`;
  const deadline = Date.now() + SPEAKER_LOCK_WAIT_MS;
  for (;;) {
    if (tryCreateLock(path, owner)) return () => releaseLock(path, owner);
    if (Date.now() >= deadline) {
      throw new Error("the voice speaker is busy: another OMC process holds the speaker lock");
    }
    if (isStaleSpeakerLock(path)) {
      reapSpeakerLock(path);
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
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    // The runner removes the record when the speech ends; a record that disappears before this read is no speaker.
    return null;
  }
  const [pidText = "", identity = "", textPath = ""] = content.split("\n");
  const pid = Number.parseInt(pidText, 10);
  const startIdentity = identity.trim();
  return Number.isInteger(pid) && pid > 0 && startIdentity !== "" && isSpokenTextPath(textPath)
    ? { pid, startIdentity, textPath }
    : null;
}

/**
 * Ends the speech's process tree. The caller has checked that the pid still holds the recorded start identity: a pid
 * that was reused belongs to another process, whose tree must not be ended. On Windows there is no process group, so
 * taskkill /T ends the runner and the engine it started.
 */
function signalSpeaker(speaker: SpeakerRecord): boolean {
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

interface StopResult {
  /** A running speech was signalled. */
  stopped: boolean;
  /** The speaker may still be alive but its identity could not be verified, so a replacement must not start. */
  blocked: boolean;
}

/**
 * Stops the speech started by speak(). The runner leads its own process group on POSIX, so the group is signalled.
 * The spoken text file is removed here too: a runner that is signalled or killed never reaches its own cleanup.
 */
export function stopSpeaking(): boolean {
  if (!existsSync(getGlobalOmcStateRoot())) return false;
  const release = acquireSpeakerLock();
  try {
    return stopSpeakingLocked().stopped;
  } finally {
    release();
  }
}

/** The body of stopSpeaking, called with the speaker lock held. */
function stopSpeakingLocked(): StopResult {
  const speaker = readSpeaker();
  const recordPath = speakerPidPath();
  if (speaker === null) {
    rmSync(recordPath, { force: true });
    return { stopped: false, blocked: false };
  }
  const identity = getProcessStartIdentitySync(speaker.pid);
  if (identity === null) {
    if (isProcessAlive(speaker.pid)) {
      // A live pid with a failed lookup may still be the speaker. Keep the record and the text so a later stop can end it.
      return { stopped: false, blocked: true };
    }
    // The pid is gone: the runner was killed before its cleanup and no speech is running.
    rmSync(recordPath, { force: true });
    try {
      rmSync(speaker.textPath, { force: true });
    } catch {
      // Best effort; the file is the runner's to remove when it is still alive.
    }
    return { stopped: false, blocked: false };
  }
  rmSync(recordPath, { force: true });
  const stopped = identity === speaker.startIdentity ? signalSpeaker(speaker) : false;
  try {
    rmSync(speaker.textPath, { force: true });
  } catch {
    // Best effort: on Windows the engine may still hold the file open for a moment after it is signalled.
  }
  return { stopped, blocked: false };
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
    const previous = stopSpeakingLocked();
    if (previous.blocked) throw new Error("could not verify the running speaker; not starting another");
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
