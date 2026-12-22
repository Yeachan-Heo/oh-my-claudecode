/**
 * User presence: is the person at the terminal, or away from it?
 *
 * Measures the input idle time of the machine the user sits at. The source is
 * replaceable: an external command (for example one that reads a laptop's idle
 * time over ssh), tmux client activity, or the local idle time on macOS, X11
 * and Windows. Notifications use the state to skip events while the user is at
 * the terminal, and hooks can add the state to the model context.
 *
 * The model follows openclaw docs/nodes/presence.md (MIT); no code is copied.
 */

import { execFile, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync, ensureDirSync } from "./atomic-write.js";
import { tmuxExecAsync } from "../cli/tmux-utils.js";

export type PresenceState = "active" | "away" | "unknown";

export interface PresenceReading {
  state: PresenceState;
  idleSeconds?: number;
  source: string;
}

/** Runs a program without a shell and returns its stdout; rejects on failure or timeout. */
export type PresenceCommandRunner = (
  file: string,
  args: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<string>;

export interface ReadPresenceOptions {
  env?: NodeJS.ProcessEnv;
  run?: PresenceCommandRunner;
  platform?: NodeJS.Platform;
  nowMs?: number;
}

export interface PresenceHintOptions extends ReadPresenceOptions {
  /** Directory holding the per-session record; the file is `presence-<sessionId>.json`. */
  stateDir: string;
  sessionId: string;
  /** Emit the line even when the state equals the last recorded one (session start). */
  force?: boolean;
}

const DEFAULT_ACTIVE_SECONDS = 120;
const MAX_IDLE_SECONDS = 30 * 24 * 60 * 60;
const QUERY_TIMEOUT_MS = 2000;
// Add-Type compiles C# on every call, which takes longer than the other queries.
const POWERSHELL_TIMEOUT_MS = 5000;
// A hint reads the source at most this often per session; between reads it reuses the recorded state.
const HINT_REUSE_MS = 30_000;
const DEFAULT_SKIP_EVENTS = "session-idle";
// These events block a pipeline waiting for the user, so they are never skipped.
const NEVER_SKIPPED_EVENTS: ReadonlySet<string> = new Set(["ask-user-question", "approval-request"]);
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const PRESENCE_STATES: ReadonlySet<string> = new Set(["active", "away", "unknown"]);

const WINDOWS_IDLE_SCRIPT = [
  'Add-Type @"',
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class OmcIdleTime {",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }",
  '  [DllImport("user32.dll")]',
  "  static extern bool GetLastInputInfo(ref LASTINPUTINFO info);",
  "  public static uint IdleMilliseconds() {",
  "    LASTINPUTINFO info = new LASTINPUTINFO();",
  "    info.cbSize = (uint)Marshal.SizeOf(info);",
  "    GetLastInputInfo(ref info);",
  "    return (uint)Environment.TickCount - info.dwTime;",
  "  }",
  "}",
  '"@',
  "[OmcIdleTime]::IdleMilliseconds()",
].join("\n");

/** Default runner: execFile with no shell, so the arguments are passed as they are. */
export const runPresenceCommand: PresenceCommandRunner = (file, args, { timeoutMs, env }) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { encoding: "utf-8", timeout: timeoutMs, env, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });

function parseSeconds(output: string): number {
  const text = output.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`not a number: ${text}`);
  return Number(text);
}

/** Windows searches the current directory for bare program names, so PowerShell is run by its System32 path. */
function powershellFile(env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  return root ? `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : "powershell";
}

function commandSetting(env: NodeJS.ProcessEnv): string | undefined {
  return env.OMC_PRESENCE_CMD?.trim() || undefined;
}

function activeSecondsThreshold(env: NodeJS.ProcessEnv): number {
  const value = env.OMC_PRESENCE_ACTIVE_SECONDS?.trim();
  return value && /^\d+$/.test(value) ? Number(value) : DEFAULT_ACTIVE_SECONDS;
}

function classify(idleSeconds: number, source: string, env: NodeJS.ProcessEnv): PresenceReading {
  const idle = Math.min(Math.max(idleSeconds, 0), MAX_IDLE_SECONDS);
  return {
    state: idle >= activeSecondsThreshold(env) ? "away" : "active",
    idleSeconds: idle,
    source,
  };
}

/**
 * Reads the presence of the user. Sources are tried in order; one that fails,
 * times out or is missing passes to the next. When none answers, the state is
 * `unknown`, and the caller treats it as "not at the terminal".
 */
export async function readPresence(options: ReadPresenceOptions = {}): Promise<PresenceReading> {
  const env = options.env ?? process.env;
  const run = options.run ?? runPresenceCommand;
  const platform = options.platform ?? process.platform;
  const nowMs = options.nowMs ?? Date.now();
  const cmd = commandSetting(env);

  const sources: Array<{ source: string; idleSeconds: () => Promise<number> }> = [];
  if (cmd) {
    const [file, ...args] = cmd.split(/\s+/);
    sources.push({
      source: "cmd",
      idleSeconds: async () => parseSeconds(await run(file, args, { timeoutMs: QUERY_TIMEOUT_MS, env })),
    });
  }
  if (env.TMUX) {
    // client_activity is the epoch second of the last client activity.
    sources.push({
      source: "tmux",
      idleSeconds: async () => {
        const { stdout } = await tmuxExecAsync(["display", "-p", "#{client_activity}"], { timeout: QUERY_TIMEOUT_MS });
        return nowMs / 1000 - parseSeconds(stdout);
      },
    });
  }
  if (platform === "darwin") {
    sources.push({
      source: "ioreg",
      idleSeconds: async () => {
        const output = await run("ioreg", ["-c", "IOHIDSystem"], { timeoutMs: QUERY_TIMEOUT_MS, env });
        const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(output);
        if (!match) throw new Error("HIDIdleTime missing");
        return Number(match[1]) / 1e9;
      },
    });
  }
  if (platform === "linux" && env.DISPLAY) {
    sources.push({
      source: "xprintidle",
      idleSeconds: async () =>
        parseSeconds(await run("xprintidle", [], { timeoutMs: QUERY_TIMEOUT_MS, env })) / 1000,
    });
  }
  if (platform === "win32") {
    const encoded = Buffer.from(WINDOWS_IDLE_SCRIPT, "utf16le").toString("base64");
    sources.push({
      source: "powershell",
      idleSeconds: async () =>
        parseSeconds(
          await run(powershellFile(env), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
            timeoutMs: POWERSHELL_TIMEOUT_MS,
            env,
          }),
        ) / 1000,
    });
  }

  for (const { source, idleSeconds } of sources) {
    try {
      const idle = await idleSeconds();
      if (Number.isFinite(idle)) return classify(idle, source, env);
    } catch {
      // Missing tool, error or timeout: the next source answers.
    }
  }
  return { state: "unknown", source: "none" };
}

/** Gate switch: OMC_PRESENCE_GATE=1. */
export function presenceGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_PRESENCE_GATE === "1";
}

/**
 * Events the gate may skip while the user is active.
 * OMC_PRESENCE_SKIP_EVENTS is a comma-separated list; default `session-idle`.
 */
export function presenceSkipEvents(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const raw = env.OMC_PRESENCE_SKIP_EVENTS ?? DEFAULT_SKIP_EVENTS;
  return new Set(
    raw
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "" && !NEVER_SKIPPED_EVENTS.has(name)),
  );
}

/** Profile choice by presence applies only when both profile names are set. */
export function presenceProfilesConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.OMC_PRESENCE_PROFILE_ACTIVE?.trim() && env.OMC_PRESENCE_PROFILE_AWAY?.trim());
}

/** Profile for a presence state; `unknown` keeps the default configuration. */
export function presenceProfileForState(state: PresenceState, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const active = env.OMC_PRESENCE_PROFILE_ACTIVE?.trim();
  const away = env.OMC_PRESENCE_PROFILE_AWAY?.trim();
  if (!active || !away) return undefined;
  if (state === "active") return active;
  if (state === "away") return away;
  return undefined;
}

interface RecordedPresence {
  state: PresenceState;
  readAtMs: number;
}

function readRecordedPresence(file: string): RecordedPresence | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as { state?: unknown; readAtMs?: unknown };
    if (typeof parsed.state !== "string" || !PRESENCE_STATES.has(parsed.state)) return undefined;
    if (typeof parsed.readAtMs !== "number") return undefined;
    return { state: parsed.state as PresenceState, readAtMs: parsed.readAtMs };
  } catch {
    return undefined;
  }
}

/** Hint switch: OMC_PRESENCE_HINT=1. */
export function presenceHintEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_PRESENCE_HINT === "1";
}

export interface PresenceHintCheck {
  /** The line for the model context, or "" when nothing should be added. */
  line: string;
  /**
   * Records the reading for this session. Call it only after the output that
   * carries `line` has been written: a line that was dropped is then due again.
   */
  commit: () => void;
}

const NO_PRESENCE_HINT: PresenceHintCheck = { line: "", commit: () => {} };

/**
 * Hint line for the model context, with the commit that records the reading.
 * The line is `user_presence=<state>` with no times and no names, so it stays
 * byte-identical while the state does not change. Without `force`, it is
 * returned only when the state differs from the one recorded for this session.
 * A recorded reading younger than HINT_REUSE_MS is reused, so a prompt does not
 * start the source again.
 */
export async function presenceHintCheck(options: PresenceHintOptions): Promise<PresenceHintCheck> {
  if (!presenceHintEnabled(options.env) || !SESSION_ID_PATTERN.test(options.sessionId)) return NO_PRESENCE_HINT;

  const nowMs = options.nowMs ?? Date.now();
  const recordFile = join(options.stateDir, `presence-${options.sessionId}.json`);
  const recorded = readRecordedPresence(recordFile);
  const reusable = recorded !== undefined && nowMs >= recorded.readAtMs && nowMs - recorded.readAtMs < HINT_REUSE_MS;
  const state = reusable && recorded ? recorded.state : (await readPresence(options)).state;

  const line = !options.force && recorded?.state === state ? "" : `user_presence=${state}`;
  const commit = (): void => {
    if (reusable) return;
    try {
      ensureDirSync(options.stateDir);
      atomicWriteFileSync(recordFile, `${JSON.stringify({ state, readAtMs: nowMs })}\n`);
    } catch {
      // The record is only a cache: without it the next prompt reads the source again.
    }
  };
  return { line, commit };
}

/** The hint line, recorded at once. Callers that write the line later use presenceHintCheck. */
export async function presenceHint(options: PresenceHintOptions): Promise<string> {
  const { line, commit } = await presenceHintCheck(options);
  commit();
  return line;
}

// The chat handoff gate asks two questions: is the screen locked, and since when. The user's own command is asked separately.
const COMMAND_TIMEOUT_MS = 5000;
/** The lock probes are quick local calls; a hung one must not hold a hook for long. */
const LOCK_PROBE_TIMEOUT_MS = 1000;
/** One answer is reused this long, so the platforms of one dispatch share a single probe. */
const LOCK_CACHE_MS = 5000;

export type ScreenState = "locked" | "unlocked" | "unknown";

export interface ScreenLockReading {
  state: ScreenState;
  /** Epoch milliseconds when the system says the current lock began; undefined when it does not say. */
  lockedSinceMs?: number;
}

let lockCache: { platform: NodeJS.Platform; at: number; reading: ScreenLockReading } | undefined;

/** Standard output of a command that exits 0, or undefined when it cannot run, fails or times out. */
function commandOutput(file: string, args: string[], timeout: number): string | undefined {
  const result = spawnSync(file, args, { encoding: "utf-8", timeout, windowsHide: true });
  return result.error || result.status !== 0 ? undefined : result.stdout;
}

/** The session loginctl is asked about: XDG_SESSION_ID, or the user's display session when the variable is unset. */
function linuxSessionId(): string | undefined {
  const fromEnv = process.env.XDG_SESSION_ID?.trim();
  if (fromEnv) return fromEnv;
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  const display = commandOutput(
    "loginctl",
    ["show-user", String(uid), "-p", "Display", "--value"],
    LOCK_PROBE_TIMEOUT_MS,
  );
  return display?.trim() || undefined;
}

function probeLinux(): ScreenLockReading {
  const session = linuxSessionId();
  if (session === undefined) return { state: "unknown" };
  const output = commandOutput(
    "loginctl",
    ["show-session", session, "-p", "LockedHint", "-p", "IdleSinceHint"],
    LOCK_PROBE_TIMEOUT_MS,
  );
  if (output === undefined) return { state: "unknown" };
  if (/^LockedHint=no$/m.test(output)) return { state: "unlocked" };
  if (!/^LockedHint=yes$/m.test(output)) return { state: "unknown" };
  // IdleSinceHint is the microsecond time the desktop marked the session idle, which it does at lock; 0 when unset.
  const since = /^IdleSinceHint=(\d+)$/m.exec(output);
  const sinceUs = since ? Number(since[1]) : 0;
  return { state: "locked", lockedSinceMs: sinceUs > 0 ? Math.floor(sinceUs / 1000) : undefined };
}

function probeDarwin(): ScreenLockReading {
  const output = commandOutput("ioreg", ["-n", "Root", "-d1"], LOCK_PROBE_TIMEOUT_MS);
  if (output === undefined) return { state: "unknown" };
  // ioreg does not give the lock time, so the handoff gate sends while the screen is locked.
  return { state: output.includes("CGSSessionScreenIsLocked") ? "locked" : "unlocked" };
}

/**
 * Screen state for the handoff gate. Linux: loginctl LockedHint of the session, with IdleSinceHint as the lock time.
 * macOS: ioreg lists CGSSessionScreenIsLocked while the screen is locked; it gives no lock time. Other platforms and
 * probes that fail report `unknown`. The answer is reused for LOCK_CACHE_MS.
 */
export function readScreenLock(platform: NodeJS.Platform = process.platform): ScreenLockReading {
  const now = Date.now();
  if (lockCache && lockCache.platform === platform && now - lockCache.at < LOCK_CACHE_MS) return lockCache.reading;
  const reading: ScreenLockReading =
    platform === "linux" ? probeLinux() : platform === "darwin" ? probeDarwin() : { state: "unknown" };
  lockCache = { platform, at: now, reading };
  return reading;
}

/** True when the shell command exits with status 0. */
export function presenceCommandOk(command: string): boolean {
  const result = spawnSync("sh", ["-c", command], { stdio: "ignore", timeout: COMMAND_TIMEOUT_MS });
  return result.status === 0;
}
