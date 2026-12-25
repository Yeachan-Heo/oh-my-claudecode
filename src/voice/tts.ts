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
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, resolve } from "path";
import { randomUUID } from "crypto";
import { getGlobalOmcStateRoot } from "../utils/paths.js";
import { getProcessStartIdentitySync, killProcessTreeSync } from "../platform/process-utils.js";

export interface TtsOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Voice id or name passed to the engine; empty means the engine default. */
  voice?: string;
}

/** A WAV render that runs longer than this is ended and rejected, so a hung engine cannot hold its caller. */
const ENGINE_TIMEOUT_MS = 60_000;

const SPEAKER_PID_FILE = "voice-speaker.pid";
const SPEAKER_LOCK_FILE = "voice-speaker.lock";
const SPOKEN_TEXT_NAME = /^voice-speech-[0-9a-f-]+\.txt$/;
const PENDING_IDENTITY = "pending";
/** A stop of the taskkill call that is bounded, so a stuck call cannot hold a hook. */
const TASKKILL_TIMEOUT_MS = 5000;
/** How long a speaker operation waits for another process before it reports the speaker as busy. */
const SPEAKER_LOCK_WAIT_MS = 10_000;
const SPEAKER_LOCK_POLL_MS = 25;
/** A lock file without a readable owner is a create that died before its write; it is recovered after this age. */
const SPEAKER_OWNERLESS_LOCK_STALE_MS = 2_000;
/** An old lock may name a reused pid; only past this age is the owner's start identity probed (a Windows probe is slow). */
const SPEAKER_LOCK_IDENTITY_PROBE_MS = 1_000;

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
export function splitArgv(template: string, variable = "OMC_VOICE_TTS_CMD"): string[] {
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
  if (quote) throw new Error(`${variable} has an unclosed quote`);
  if (inToken) tokens.push(current);
  return tokens;
}

function fill(token: string, values: Record<string, string>): string {
  return token.replace(/\{(text_path|audio_path|voice)\}/g, (_, key: string) => values[key] ?? "");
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

/** Whether any process in the runner-led group still exists (POSIX), so a term that the engine ignored is noticed. */
function isSpeakerGroupAlive(pid: number): boolean {
  if (process.platform === "win32") return isProcessAlive(pid);
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

let cachedOwnStartIdentity: string | null | undefined;

/** The lock owner identity is stable for the life of this process, so the Windows probe runs at most once. */
function ownStartIdentity(): string | null {
  if (cachedOwnStartIdentity === undefined) cachedOwnStartIdentity = getProcessStartIdentitySync(process.pid);
  return cachedOwnStartIdentity;
}

/** One read of a lock file, bound to the file identity that was observed before and after the read. */
interface LockSnapshot {
  raw: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeMs: number;
}

function readLockSnapshot(path: string): LockSnapshot | null {
  try {
    const first = statSync(path, { bigint: true });
    if (!first.isFile()) return null;
    const raw = readFileSync(path, "utf8");
    const second = statSync(path, { bigint: true });
    if (first.dev !== second.dev || first.ino !== second.ino || first.size !== second.size) return null;
    return { raw, dev: second.dev, ino: second.ino, size: second.size, mtimeMs: Number(second.mtimeMs) };
  } catch {
    return null;
  }
}

function sameLockArtifact(left: LockSnapshot, right: LockSnapshot): boolean {
  return left.raw === right.raw && left.dev === right.dev && left.ino === right.ino && left.size === right.size;
}

interface LockOwner {
  pid: number;
  /** Empty when the creator could not read its own start identity; liveness then falls back to the pid. */
  processStart: string;
}

function parseLockOwner(raw: string): LockOwner | null {
  try {
    const value = JSON.parse(raw) as { pid?: unknown; processStart?: unknown };
    if (!Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) return null;
    return {
      pid: value.pid as number,
      processStart: typeof value.processStart === "string" ? value.processStart : "",
    };
  } catch {
    return null;
  }
}

function canReclaimLock(snapshot: LockSnapshot): boolean {
  const owner = parseLockOwner(snapshot.raw);
  if (owner !== null) {
    if (!isProcessAlive(owner.pid)) return true;
    if (owner.processStart === "") return false;
    // A fresh lock belongs to a live operation; only a lock old enough to be a leftover is checked for pid reuse, so a
    // normal contention wait does not run the (slow on Windows) start-identity probe on every poll.
    if (Date.now() - snapshot.mtimeMs <= SPEAKER_LOCK_IDENTITY_PROBE_MS) return false;
    const current = getProcessStartIdentitySync(owner.pid);
    return current !== null && current !== owner.processStart;
  }
  // A crash between the exclusive create and its content write leaves an ownerless file. It becomes reclaimable only
  // after the write could have finished, so a live creator is never mistaken for a dead one.
  return Date.now() - snapshot.mtimeMs > SPEAKER_OWNERLESS_LOCK_STALE_MS;
}

/**
 * Removes exactly the lock artifact that was inspected. Renaming the artifact to a quarantine path makes the identity
 * check atomic with respect to competing reapers: a replacement publication stays at the lock path and is never
 * unlinked by an earlier stale decision.
 */
function reclaimLock(path: string, observed: LockSnapshot): void {
  const current = readLockSnapshot(path);
  if (current === null || !sameLockArtifact(current, observed)) return;
  const quarantine = `${path}.reclaim.${process.pid}.${randomUUID()}`;
  try {
    renameSync(path, quarantine);
  } catch {
    return;
  }
  const moved = readLockSnapshot(quarantine);
  if (moved !== null && sameLockArtifact(moved, observed)) {
    try {
      rmSync(quarantine, { force: true });
      return;
    } catch {
      // Restore below rather than leave the lock path absent.
    }
  }
  // A replacement was moved instead of the observed lock, or its deletion was denied: put it back when the path is
  // still free. A replacement that already won the path is left at the path, never deleted.
  try {
    linkSync(quarantine, path);
    rmSync(quarantine, { force: true });
  } catch {
    // A replacement already won the path; leave the quarantined artifact for the recovery path.
  }
}

/**
 * Takes the lock that serializes speaker operations between OMC processes. Without it, a second speak() that starts
 * while the first is between spawning its runner and writing the record stops nothing and can overlap the audio.
 * Locks are reclaimed only from a dead owner or an ownerless publication; a live owner is waited for, and the wait is
 * bounded so a wedge reports the speaker as busy instead of starting another.
 */
function acquireSpeakerLock(): () => void {
  const path = join(getGlobalOmcStateRoot(), SPEAKER_LOCK_FILE);
  const owner = JSON.stringify({ pid: process.pid, processStart: ownStartIdentity() ?? "", nonce: randomUUID() });
  const deadline = Date.now() + SPEAKER_LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(path, owner, { flag: "wx", mode: 0o600 });
      return () => {
        const current = readLockSnapshot(path);
        if (current !== null && current.raw === owner) rmSync(path, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (Date.now() >= deadline) {
      throw new Error("the voice speaker is busy: another OMC process holds the speaker lock");
    }
    const observed = readLockSnapshot(path);
    if (observed !== null && canReclaimLock(observed)) {
      reclaimLock(path, observed);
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

/** The record is three lines: the runner's pid, its start identity (or `pending`), and the text file it speaks. */
function readSpeaker(): SpeakerRecord | null | "unreadable" {
  const path = speakerPidPath();
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    // The runner removes the record when the speech ends; only a missing record is no speaker. Any other read failure
    // leaves a record that may name a live runner, so the caller must not delete it or start a replacement.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  const [pidText = "", identity = "", textPath = ""] = content.split("\n");
  const pid = Number.parseInt(pidText, 10);
  const startIdentity = identity.trim();
  return Number.isInteger(pid) && pid > 0 && startIdentity !== "" && isSpokenTextPath(textPath)
    ? { pid, startIdentity, textPath }
    : null;
}

type SignalOutcome = "signalled" | "gone" | "failed";

/**
 * Ends the speech's process tree. The caller has checked that the pid still holds the recorded start identity: a pid
 * that was reused belongs to another process, whose tree must not be ended. On POSIX the runner leads its own process
 * group, so SIGTERM is immediately escalated to SIGKILL: a synchronous caller cannot wait for the group to be reaped,
 * and a term the engine ignores must not leave audio running under a replacement. On Windows there is no process group,
 * so taskkill /T /F ends the runner and the engine it started.
 */
function signalSpeaker(speaker: SpeakerRecord): SignalOutcome {
  if (process.platform === "win32") {
    const status = spawnSync("taskkill", ["/PID", String(speaker.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: TASKKILL_TIMEOUT_MS,
    }).status;
    return status === 0 ? "signalled" : isSpeakerGroupAlive(speaker.pid) ? "failed" : "gone";
  }
  if (!isSpeakerGroupAlive(speaker.pid)) return "gone";
  try {
    process.kill(-speaker.pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return "gone";
    if (!isSpeakerGroupAlive(speaker.pid)) return "gone";
    return "failed";
  }
  try {
    process.kill(-speaker.pid, "SIGKILL");
    return "signalled";
  } catch (error) {
    // ESRCH means the group exited between the term and the kill, which is the successful case.
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return "signalled";
    return isSpeakerGroupAlive(speaker.pid) ? "failed" : "signalled";
  }
}

/**
 * A dead runner does not prove that its engine group is ours: a stale pid can be reused by an unrelated group leader after
 * the original group exits. Ownership of the surviving group cannot be verified, so this only reports whether it is gone;
 * the caller keeps the record and blocks replacement while the group is still alive.
 */
function isOrphanedSpeakerGroupGone(pid: number): boolean {
  return !isSpeakerGroupAlive(pid);
}

/** Ends a runner that was spawned but has no published record yet, and reports whether its group is gone. */
function endUntrackedSpeaker(pid: number): boolean {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: TASKKILL_TIMEOUT_MS,
    });
    return !isSpeakerGroupAlive(pid);
  }
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch (error) {
    // A synchronous caller cannot wait for its own child to be reaped, so a delivered SIGKILL is treated as enough.
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Publishes a record atomically, so a failed write never destroys the pending record that already exists. */
function publishSpeakerRecord(path: string, content: string): void {
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, content, { mode: 0o600 });
    renameSync(tempPath, path);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

interface StopResult {
  /** A running speech was signalled. */
  stopped: boolean;
  /** The speaker may still be alive or could not be ended, so a replacement must not start. */
  blocked: boolean;
}

function removeSpeaker(recordPath: string, textPath: string): void {
  rmSync(recordPath, { force: true });
  try {
    rmSync(textPath, { force: true });
  } catch {
    // Best effort: on Windows the engine may still hold the file open for a moment after it is signalled.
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
    return stopSpeakingLocked().stopped;
  } finally {
    release();
  }
}

/** The body of stopSpeaking, called with the speaker lock held. */
function stopSpeakingLocked(): StopResult {
  const speaker = readSpeaker();
  const recordPath = speakerPidPath();
  if (speaker === "unreadable") {
    // The record exists but cannot be read; it may name a live runner, so keep it and block any replacement.
    return { stopped: false, blocked: true };
  }
  if (speaker === null) {
    rmSync(recordPath, { force: true });
    return { stopped: false, blocked: false };
  }
  if (speaker.startIdentity === PENDING_IDENTITY) {
    if (isProcessAlive(speaker.pid)) {
      // The startup lookup failed, so this pid cannot be told apart from a reused one. Keep the record so no second
      // engine starts over the live runner, and let the runner remove the record when it ends.
      return { stopped: false, blocked: true };
    }
    // The runner is gone; an engine that outlived it cannot be distinguished from an unrelated reused group, so keep
    // the record and block replacement until the group is gone.
    if (!isOrphanedSpeakerGroupGone(speaker.pid)) return { stopped: false, blocked: true };
    removeSpeaker(recordPath, speaker.textPath);
    return { stopped: false, blocked: false };
  }
  const identity = getProcessStartIdentitySync(speaker.pid);
  if (identity === null) {
    if (isProcessAlive(speaker.pid)) {
      // A live pid with a failed lookup may still be the speaker. Keep the record and text so a later stop can end it.
      return { stopped: false, blocked: true };
    }
    // The pid is gone: the runner was killed before its cleanup. Its group may still play, and a reused group id cannot
    // be told apart from ours, so keep tracking and block replacement until the group is gone.
    if (!isOrphanedSpeakerGroupGone(speaker.pid)) return { stopped: false, blocked: true };
    removeSpeaker(recordPath, speaker.textPath);
    return { stopped: false, blocked: false };
  }
  if (identity !== speaker.startIdentity) {
    // The pid was reused by another process: the runner that spoke is gone, and its group id could not have survived it.
    removeSpeaker(recordPath, speaker.textPath);
    return { stopped: false, blocked: false };
  }
  const outcome = signalSpeaker(speaker);
  if (outcome === "failed") {
    // The speaker could not be confirmed gone. Keep its record so a later stop can retry, and do not let a new engine start.
    return { stopped: false, blocked: true };
  }
  removeSpeaker(recordPath, speaker.textPath);
  return { stopped: outcome === "signalled", blocked: false };
}

/**
 * Speaks the text in a detached process and records its pid and start identity in the state
 * directory. A speech already running is stopped first. Returns the pid, or null when there is
 * nothing to say.
 *
 * Cost: on Windows every start-identity lookup runs powershell, which takes a few hundred milliseconds to 3 seconds;
 * speak() does up to two of them when it stops a running speech, and the first lock operation reads this process's own
 * identity once. A concurrent speak() in another OMC process is waited for through the speaker lock, so a caller can also
 * wait for that process's stop and start. A caller in a hook must not wait for this on the hook's own budget; a failed
 * engine start is not reported (the runner exits and the speech is silent).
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
    const recordPath = speakerPidPath();
    // Publish the record before the slow start-identity lookup: until it completes, another stop must know that a
    // runner exists so it cannot start a second engine over it.
    try {
      publishSpeakerRecord(recordPath, `${child.pid}\n${PENDING_IDENTITY}\n${textPath}\n`);
    } catch (error) {
      // An unpublished runner cannot be stopped by a later reply; end it now rather than leave it untracked.
      if (!endUntrackedSpeaker(child.pid)) {
        // The group survived the force stop; a replacement must not start over it.
        try {
          publishSpeakerRecord(recordPath, `${child.pid}\n${PENDING_IDENTITY}\n${textPath}\n`);
        } catch {
          // The state directory cannot hold the record either; the force stop is the only remaining guard.
        }
      }
      rmSync(textPath, { force: true });
      throw error;
    }
    const startIdentity = getProcessStartIdentitySync(child.pid);
    // Without a verified identity the runner cannot be told apart from a reused pid later. The pending record remains
    // so a later stop blocks on the live pid instead of losing the runner.
    if (startIdentity !== null) {
      try {
        publishSpeakerRecord(recordPath, `${child.pid}\n${startIdentity}\n${textPath}\n`);
      } catch (error) {
        // The atomic publication kept the pending record, but the live runner is not verifiable; end it and clear the
        // record only when the force stop succeeded, otherwise keep the pending record to block a replacement.
        if (endUntrackedSpeaker(child.pid)) removeSpeaker(recordPath, textPath);
        throw error;
      }
    }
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

/**
 * The argv template of the file render: OMC_VOICE_TTS_WAV_CMD, else the platform engine's form that writes {audio_path}.
 */
function wavEngineTemplate(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, voice: string): string[] {
  const configured = env.OMC_VOICE_TTS_WAV_CMD?.trim();
  if (configured) return splitArgv(configured, "OMC_VOICE_TTS_WAV_CMD");
  const voiceArgs = voice ? ["-v", "{voice}"] : [];
  if (platform === "darwin") {
    return ["say", ...voiceArgs, "-f", "{text_path}", "-o", "{audio_path}", "--data-format=LEI16@22050"];
  }
  if (platform === "linux") {
    return ["espeak-ng", ...voiceArgs, "-f", "{text_path}", "-w", "{audio_path}"];
  }
  throw new Error(`no default voice engine on ${platform}; set OMC_VOICE_TTS_WAV_CMD`);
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
    template = wavEngineTemplate(env, options.platform ?? process.platform, options.voice ?? "");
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

  return new Promise((resolvePromise, reject) => {
    const cleanup = () => rmSync(workDir, { recursive: true, force: true });
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        stdio: "ignore",
        windowsHide: true,
        env: engineEnv(env),
        // On POSIX the engine leads its own process group, so a timeout signals every process it started.
        detached: process.platform !== "win32",
      });
    } catch (error) {
      // A synchronous spawn failure (EINVAL for a .cmd file without a shell, for example) must not leave the text directory behind.
      cleanup();
      reject(new Error(`voice engine ${cmd} failed to start: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const timer = setTimeout(() => {
      if (child.pid !== undefined) killProcessTreeSync(child.pid, "SIGKILL");
      else child.kill("SIGKILL");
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
      resolvePromise();
    });
  });
}
