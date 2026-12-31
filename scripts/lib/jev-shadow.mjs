/* global process, URL */

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appendRegularFile, readRegularFile } from "./regular-file.mjs";
import {
  isJevLogContextEnabled,
  isJevRowTelemetryEnabled,
  isJevStateOmitIdsEnabled,
  JEV_ROW_NO_ANSWER,
  jevLogContextOf,
  jevMayAsk,
  jevProfilePoints,
  jevSessionStrict,
  parseJevEnv,
  resolveJevEndpoint,
  resolveJevLogDir,
  resolveJevLogMaxBytes,
  resolveJevTimeoutMs,
  rotateJevLog,
} from "../jev-resolve.mjs";
import { privatePathMask } from "./jev-private-paths.mjs";
import { noulProbability } from "./jev-answers.mjs";
import { offRecordMarkedSync } from "./off-record-gate.mjs";
import { jevEnvWithProfile, jevRegistryText, selectJevProfile } from "./jev-profile.mjs";
import { externalLlmDisabled } from "./external-llm.mjs";

const SWEEP_THROTTLE_MS = 60 * 60 * 1000; // 1 hour
const ACTIVE_RESOLVER_TIMEOUT_BUFFER_MS = 500;
// model-routing decides the model and effort of a subagent call, and a lost
// answer costs that choice, so its resolver gets 3 s more to start and finish
// before spawnSync kills it (a cold start under load can take a second or more).
const MODEL_ROUTING_RESOLVER_EXTRA_BUFFER_MS = 3000;

/**
 * Time the hook gives the resolver process beyond the request timeout
 * (OMC_JEV_TIMEOUT_MS) before it kills it.
 */
export function activeResolverBufferMs(point) {
  return (
    ACTIVE_RESOLVER_TIMEOUT_BUFFER_MS +
    (point === "model-routing" ? MODEL_ROUTING_RESOLVER_EXTRA_BUFFER_MS : 0)
  );
}

// Opt-in shared breaker (OMC_JEV_BREAKER=1, see jev-breaker.mjs): the hook
// shows one notice per session and outage. Without the variable the module is
// not loaded; a module that fails to load means no notice, never a failed hook.
let jevBreaker;
if (String(process.env.OMC_JEV_BREAKER ?? "").trim() === "1") {
  try {
    jevBreaker = await import("./jev-breaker.mjs");
  } catch {
    jevBreaker = undefined;
  }
}
let jevSessionId;
let jevInSubagent = false;

/**
 * Tell the Jev channel which Claude Code session this hook call belongs to
 * (the hook input's session_id). Used only to show the breaker's outage
 * notice once per session; without it the notice is once per outage.
 * agentId is the hook input's agent_id, present only for a call made inside a
 * subagent: subagents share the session id, but their output never reaches the
 * user, so a hook of a subagent does not show or use up the notice.
 */
export function setJevSessionId(sessionId, agentId) {
  jevSessionId = typeof sessionId === "string" && sessionId ? sessionId : undefined;
  jevInSubagent = typeof agentId === "string" && agentId !== "";
}

let outageNoticeArmed = false;

/**
 * Add the breaker's outage notice to this hook's own output: the first JSON
 * object the hook writes to stdout gets a `systemMessage` (appended to one it
 * already has). The notice is claimed only when that write happens, so a hook
 * that exits without output does not use it up, and only one process per
 * session and outage shows it. Never throws.
 */
function armOutageNotice(settings, breaker) {
  if (outageNoticeArmed || jevInSubagent || !settings || !breaker) return;
  outageNoticeArmed = true;
  try {
    const write = process.stdout.write;
    let done = false;
    process.stdout.write = function writeWithJevNotice(chunk, ...rest) {
      if (!done && typeof chunk === "string" && chunk.trimStart().startsWith("{")) {
        try {
          const output = JSON.parse(chunk);
          if (output && typeof output === "object" && !Array.isArray(output)) {
            done = true;
            process.stdout.write = write;
            // The file's state at write time: concurrent openers may have
            // extended it, and a breaker that closed meanwhile needs no notice.
            const shown = jevBreaker.readBreaker(settings);
            const message = shown && jevBreaker.claimOutageNotice(settings, jevSessionId, shown);
            if (message) {
              // Also on stderr, for hosts that do not display systemMessage.
              process.stderr.write(message + "\n");
              output.systemMessage = typeof output.systemMessage === "string" && output.systemMessage
                ? output.systemMessage + "\n" + message
                : message;
              const indent = /^\{\r?\n( +)"/.exec(chunk.trimStart())?.[1].length ?? 0;
              chunk = JSON.stringify(output, null, indent) + (chunk.endsWith("\n") ? "\n" : "");
            }
          }
        } catch {
          // Not one JSON object: written unchanged.
        }
      }
      return write.call(this, chunk, ...rest);
    };
  } catch {
    // The notice is advisory.
  }
}

/**
 * The resolver of an active hook was killed after the hook's time limit or
 * ended without a result, so it wrote no row itself: append
 * {ts, point, mode:"degraded", reason, exit_status?, exit_signal?,
 * spawn_error?, durationMs} to shadow.jsonl (how the process ended, no request
 * content, no stderr). Only with OMC_JEV_BREAKER=1, and only when
 * OMC_JEV_LOG_DIR is set (the default per-project directory is resolved
 * asynchronously, by the resolver alone). Never throws.
 */
function recordResolverEnded(point, result, durationMs) {
  try {
    const logDir = process.env.OMC_JEV_LOG_DIR;
    if (!logDir) return;
    mkdirSync(logDir, { recursive: true });
    const code = result?.error?.code;
    const how = {};
    if (Number.isInteger(result?.status)) how.exit_status = result.status;
    if (typeof result?.signal === "string") how.exit_signal = result.signal;
    if (typeof code === "string" && code !== "ETIMEDOUT") how.spawn_error = code;
    appendRegularFile(
      join(logDir, "shadow.jsonl"),
      JSON.stringify({
        ts: new Date().toISOString(),
        point,
        mode: "degraded",
        reason: code === "ETIMEDOUT" ? "resolver-timeout" : "resolver-exit",
        ...(isJevRowTelemetryEnabled(process.env) ? JEV_ROW_NO_ANSWER : {}),
        ...how,
        durationMs,
      }) + "\n",
    );
  } catch {
    // A logging failure must never affect the hook.
  }
}

/**
 * The environment of the Jev request as the resolver applies it: with OMC_JEV_ENDPOINT_PROFILE or OMC_JEV_FALLBACK_PROFILE set,
 * the address and key of the selected profile (the selection withEndpointProfile takes); otherwise the process environment.
 */
function hookJevEnv() {
  const env = process.env;
  const hasProfile = String(env.OMC_JEV_ENDPOINT_PROFILE ?? "").trim() !== "" || String(env.OMC_JEV_FALLBACK_PROFILE ?? "").trim() !== "";
  if (!hasProfile) return env;
  return jevEnvWithProfile(env, selectJevProfile(env, jevRegistryText(env), externalLlmDisabled(process.cwd(), env)));
}

/**
 * Breaker settings for this hook process, or undefined without OMC_JEV_BREAKER=1. The endpoint and key are those the resolver
 * writes its breaker state under, so the hook reads the same state. Exported for tests.
 */
export function hookBreakerSettings() {
  if (!jevBreaker) return undefined;
  try {
    const env = hookJevEnv();
    return jevBreaker.breakerSettings(env, resolveJevEndpoint(env), env.TYPESAFE_API_KEY);
  } catch {
    return undefined;
  }
}

/**
 * Get the cross-process sweep throttle marker path.
 * Keep the marker below the user's private state directory, not shared tmp.
 */
function getSweepThrottleMarkerPath() {
  const home = homedir();
  const omcDir = join(home, ".omc");
  const stateDir = join(omcDir, "state");
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    for (const directory of [home, omcDir, stateDir]) {
      const stats = lstatSync(directory);
      if (!stats.isDirectory() || stats.isSymbolicLink()) return undefined;
      if (
        typeof process.getuid === "function" &&
        (stats.uid !== process.getuid() || (stats.mode & 0o022) !== 0)
      ) {
        return undefined;
      }
    }
    return join(stateDir, ".jev-sweep-throttle");
  } catch {
    return undefined;
  }
}

function isOwnedMarkerFile(stats) {
  return (
    stats.isFile() &&
    (typeof process.getuid !== "function" || stats.uid === process.getuid())
  );
}

/**
 * Check if sweep should run based on throttle marker mtime.
 */
function shouldRunSweep(markerPath) {
  if (!markerPath) return false;
  try {
    const stats = lstatSync(markerPath);
    return (
      isOwnedMarkerFile(stats) &&
      Date.now() - stats.mtimeMs >= SWEEP_THROTTLE_MS
    );
  } catch (error) {
    // Only a missing marker permits an initial sweep; inaccessible markers fail closed.
    return error?.code === "ENOENT";
  }
}

/**
 * Update sweep throttle marker mtime to now.
 */
function updateSweepMarker(markerPath) {
  if (!markerPath) return false;

  const noFollow = constants.O_NOFOLLOW ?? 0;
  // O_NONBLOCK: a FIFO at the marker has no reader here, so the open fails at once (ENXIO) instead of waiting for one.
  const nonBlock = constants.O_NONBLOCK ?? 0;
  let descriptor;
  try {
    descriptor = openSync(markerPath, constants.O_WRONLY | nonBlock | noFollow);
  } catch (error) {
    if (error?.code !== "ENOENT") return false;
  }

  if (descriptor === undefined) {
    try {
      descriptor = openSync(
        markerPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
        0o600,
      );
    } catch {
      return false;
    }
  }

  try {
    if (!isOwnedMarkerFile(fstatSync(descriptor))) return false;
    const now = new Date();
    futimesSync(descriptor, now, now);
    return true;
  } catch {
    return false;
  } finally {
    closeSync(descriptor);
  }
}

function createSweepLockFile(lockPath) {
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);
  let descriptor;
  try {
    descriptor = openSync(lockPath, flags, 0o600);
    const stats = fstatSync(descriptor);
    if (!isOwnedMarkerFile(stats)) {
      closeSync(descriptor);
      unlinkSync(lockPath);
      return undefined;
    }
    writeFileSync(descriptor, String(process.pid));
    return { path: lockPath, descriptor, dev: stats.dev, ino: stats.ino };
  } catch {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Best effort
      }
    }
    return undefined;
  }
}

function releaseSweepLock(lock) {
  try {
    closeSync(lock.descriptor);
  } catch {
    // Best effort
  }
  try {
    const stats = lstatSync(lock.path);
    if (stats.dev === lock.dev && stats.ino === lock.ino) unlinkSync(lock.path);
  } catch {
    // Best effort
  }
}

function acquireSweepLock(markerPath, now = Date.now()) {
  if (!markerPath) return undefined;
  const bucket = Math.floor(now / SWEEP_THROTTLE_MS);
  return createSweepLockFile(`${markerPath}.lock-${bucket}`);
}

function removeExpiredSweepLocks(markerPath, now = Date.now()) {
  if (!markerPath) return;
  const currentBucket = Math.floor(now / SWEEP_THROTTLE_MS);
  const lockPrefix = `${basename(markerPath)}.lock-`;
  try {
    for (const entry of readdirSync(dirname(markerPath))) {
      if (!entry.startsWith(lockPrefix)) continue;
      const bucket = Number(entry.slice(lockPrefix.length));
      if (!Number.isSafeInteger(bucket) || bucket >= currentBucket - 1)
        continue;

      const lockPath = join(dirname(markerPath), entry);
      try {
        const stats = lstatSync(lockPath);
        if (isOwnedMarkerFile(stats)) unlinkSync(lockPath);
      } catch {
        // Best effort: ignore missing or inaccessible old lock files.
      }
    }
  } catch {
    // Best effort: old lock cleanup must not block sweep or judgment recording.
  }
}

// A pipe, a device, a directory or a link at the path is no sweep lock: Jev creates its locks with O_EXCL and O_NOFOLLOW,
// so none of those is one of them, and it does not hold the sweep back.
export function hasActivePreviousSweepLock(markerPath, now = Date.now()) {
  if (!markerPath) return true;
  const currentBucket = Math.floor(now / SWEEP_THROTTLE_MS);
  const previousPath = `${markerPath}.lock-${currentBucket - 1}`;
  try {
    const stats = lstatSync(previousPath);
    if (!stats.isFile()) return false;
    if (!isOwnedMarkerFile(stats)) return true;
    const pid = Number(readRegularFile(previousPath));
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      return now - stats.mtimeMs < SWEEP_THROTTLE_MS;
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code !== "ESRCH";
    }
  } catch (error) {
    // A regular file that became a pipe between the lstat and the read is no lock either (ENOTREG).
    return error?.code !== "ENOENT" && error?.code !== "ENOTREG";
  }
}

/**
 * Get the Jev mode for a point: 'off' | 'shadow' | 'active'.
 * Reuses the script resolver's config gates and union activation semantics.
 * permissionMode is the hook input's permission_mode; see parseJevEnv.
 */
export function jevModeFor(point, env = process.env, permissionMode) {
  return parseJevEnv(point, env, permissionMode);
}

/**
 * Check if Jev is opted in for a point (shadow or active, not off).
 * Backward-compatible boolean API for existing callers.
 */
export function isJevShadowOptedIn(point, env = process.env, permissionMode) {
  return jevModeFor(point, env, permissionMode) !== "off";
}

/**
 * The intent point is retired (#5039). OMC_JEV entries naming it and OMC_JEV_INTENT_APPLY are
 * ignored. Returns the notice to show, or null. Called once per session from SessionStart only:
 * per-prompt hooks and the HUD do not print it. The variables are removed two minor releases
 * after the one that carries this notice.
 */
export function retiredIntentNotice(env = process.env) {
  const names = String(env.OMC_JEV || "").split(",").map((entry) => {
    const token = entry.trim();
    const colon = token.lastIndexOf(":");
    return colon === -1 ? token : token.slice(0, colon);
  });
  const applySet = String(env.OMC_JEV_INTENT_APPLY ?? "").trim() !== "";
  if (!names.includes("intent") && !applySet) return null;
  return "[jev] The intent point is retired: OMC_JEV=intent and OMC_JEV_INTENT_APPLY have no effect and will be removed two minor releases after this one.";
}

/**
 * Sweep and remove stale /tmp/omc-jev-* directories older than the given threshold.
 * Used for cleaning up leaked temp dirs from previous sessions.
 * Returns the count of successfully removed directories.
 */
export function sweepStaleTempDirs(maxAgeMs = 24 * 60 * 60 * 1000) {
  // On platforms without a comparable user id, do not delete from a possibly
  // shared temp root because directory ownership cannot be verified.
  if (typeof process.getuid !== "function") return 0;
  const tmpDir = tmpdir();
  const now = Date.now();
  let cleaned = 0;

  try {
    const entries = readdirSync(tmpDir);
    for (const entry of entries) {
      if (!entry.startsWith("omc-jev-")) continue;

      const fullPath = join(tmpDir, entry);
      try {
        const stats = lstatSync(fullPath);
        const ownedByCurrentUser = stats.uid === process.getuid();
        if (!stats.isDirectory() || !ownedByCurrentUser) continue;

        const contents = readdirSync(fullPath);
        if (contents.length !== 1 || contents[0] !== "request.json") continue;

        const requestStats = lstatSync(join(fullPath, "request.json"));
        const requestOwnedByCurrentUser = requestStats.uid === process.getuid();
        if (
          requestStats.isFile() &&
          requestOwnedByCurrentUser &&
          now - stats.mtimeMs > maxAgeMs
        ) {
          rmSync(fullPath, { recursive: true, force: true });
          cleaned++;
        }
      } catch {
        // Skip entries that can't be stat'd or removed
      }
    }
  } catch {
    // If we can't read the tmp directory, skip the sweep
  }

  return cleaned;
}

/**
 * Read the active Noul answer of a recordJevShadow() result as a probability
 * of "yes" (0-1). The API returns a number; a boolean is accepted too and maps
 * to 1 or 0. Returns undefined for a shadow, off or degraded call, a missing
 * answer, an answer whose type is not "noul", or a value that is not a finite
 * number in 0-1, so the caller falls back to its heuristic. When the result
 * carries an `answers` map the answer is read by `questionName` only: a name
 * the map lacks returns undefined, never another question's answer. Without a
 * map the single `answer` is read.
 */
export function jevNoulOf(result, questionName) {
  if (result?.mode !== "active") return undefined;
  // With an answers map the answer is read by question name only: a name the
  // map lacks must not fall back to result.answer, which can be the answer to
  // a different question. Without a map the single answer is used.
  const answer =
    result.answers && typeof result.answers === "object"
      ? Object.hasOwn(result.answers, questionName)
        ? result.answers[questionName]
        : undefined
      : result.answer;
  if (answer?.type !== "noul") return undefined;
  return noulProbability(answer);
}

/**
 * Fire-and-record one script-side judgment.
 * - Shadow mode: fire-and-forget, returns undefined immediately
 * - Active mode: waits (sync) for Jev answer, returns { mode, answer, answers, ... }
 *   (`answers` maps every question name to its answer; read multi-question
 *   points by name, never by position)
 * - Off mode: returns undefined
 * An opted-in point dispatches in shadow mode if waitForAnswer is false or
 * the shared breaker is open and covers the point.
 * Falls back to undefined (caller uses heuristic) on timeout/error/parse-failure.
 * permissionMode is the hook input's permission_mode; it travels in the
 * request so the resolver logs the same mode the caller acted on.
 * pointer ({expanded, unexpanded}) is the pointer telemetry of the
 * request; it travels in the request file only when given.
 */
export function recordJevShadow({ point, state, questions, heuristic, permissionMode, toolUseId, pointer, waitForAnswer = true }) {
  const mode = jevModeFor(point, process.env, permissionMode);
  if (mode === "off") return undefined;
  // An off-record session sends nothing: as with the point off, no process starts and no record is written.
  if (offRecordMarkedSync(jevSessionId)) return undefined;
  // Opt-in shared breaker: the resolver holds the call back itself and logs
  // it. While the breaker is open an active hook does not wait for that: the
  // resolver runs in the background as in shadow mode and the twin decides.
  const breakerSettings = hookBreakerSettings();
  // A breaker of scope "low" (opt-in, OMC_JEV_BREAKER_TIMEOUT_LOW=1) holds back only
  // low-priority points: for any other point the hook keeps its mode.
  const openBreaker = breakerSettings && jevBreaker.readBreaker(breakerSettings);
  const heldBack = Boolean(openBreaker) && jevBreaker.breakerCovers(openBreaker, point);
  if (heldBack) armOutageNotice(breakerSettings, openBreaker);
  const spawnMode = heldBack || !waitForAnswer ? "shadow" : mode;

  // Throttled best-effort sweep of stale temp directories (once per hour)
  // This cleans up leftovers from killed resolvers that couldn't clean themselves
  const markerPath = getSweepThrottleMarkerPath();
  try {
    if (shouldRunSweep(markerPath)) {
      removeExpiredSweepLocks(markerPath);
      if (!hasActivePreviousSweepLock(markerPath)) {
        const lock = acquireSweepLock(markerPath);
        if (lock) {
          try {
            if (shouldRunSweep(markerPath) && updateSweepMarker(markerPath)) {
              sweepStaleTempDirs(24 * 60 * 60 * 1000); // Clean dirs older than 24h
            }
          } finally {
            releaseSweepLock(lock);
          }
        }
      }
    }
  } catch {
    // Best effort: marker or sweep failures never affect judgment recording
  }

  let tempDir;
  let requestFile;
  try {
    tempDir = mkdtempSync(join(tmpdir(), "omc-jev-"));
    requestFile = join(tempDir, "request.json");
    const logContext = requestLogContext(point);
    const startedAt = Date.now();

    writeFileSync(
      requestFile,
      JSON.stringify({
        point,
        state,
        questions,
        heuristic,
        permissionMode,
        spawnMode,
        ...(toolUseId ? { tool_use_id: toolUseId } : {}),
        ...(logContext ? { context: logContext } : {}),
        ...(pointer
          ? {
              pointer: {
                expanded: pointer.expanded === true,
                unexpanded: typeof pointer.unexpanded === "string" && pointer.unexpanded !== "" ? pointer.unexpanded : null,
              },
            }
          : {}),
      }),
      {
        encoding: "utf8",
        mode: 0o600,
      },
    );

    if (spawnMode === "shadow") {
      // Fire-and-forget for shadow mode
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(new URL("../jev-resolve.mjs", import.meta.url)),
          "--request-file",
          requestFile,
        ],
        {
          detached: true,
          stdio: ["ignore", "ignore", "ignore"],
          env: process.env,
          windowsHide: true,
        },
      );
      child.on("error", () => {
        // Clean up temp dir on spawn error
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Best effort
        }
      });
      child.unref();
      return undefined;
    }

    // Active mode: spawn synchronously and read result
    if (spawnMode === "active") {
      try {
        const hookTimeoutMs = resolveJevTimeoutMs(
          process.env,
          activeResolverBufferMs(point),
        );
        const spawnedAt = Date.now();
        const result = spawnSync(
          process.execPath,
          [
            fileURLToPath(new URL("../jev-resolve.mjs", import.meta.url)),
            "--request-file",
            requestFile,
          ],
          {
            stdio: ["ignore", "pipe", "ignore"],
            windowsHide: true,
            // With the breaker the resolver learns when this hook kills it and
            // ends its own request 100 ms earlier (OMC_JEV_HOOK_DEADLINE).
            env: breakerSettings?.breaker
              ? { ...process.env, OMC_JEV_HOOK_DEADLINE: String(spawnedAt + hookTimeoutMs - 100) }
              : process.env,
            encoding: "utf8",
            timeout: hookTimeoutMs,
          },
        );

        // With the breaker, a resolver killed at the limit may already have written its row and printed its
        // whole result (an unfinished response body keeps the process alive): that result counts, and the
        // hook adds no second row for the same request.
        const keptAlive = Boolean(breakerSettings?.breaker) && result.error?.code === "ETIMEDOUT";
        let resolverWroteRow = false;
        if (result.stdout && (result.status === 0 || keptAlive)) {
          try {
            const parsed = JSON.parse(result.stdout);
            // This request opened the shared breaker.
            if (breakerSettings && parsed?.breaker) armOutageNotice(breakerSettings, parsed.breaker);
            resolverWroteRow = Boolean(parsed?.reason); // Resolver row has a reason field.
            rememberJevModel(point, parsed);
            return parsed;
          } catch {
            // Parse error: fall back to heuristic (output cut by the kill: recorded below)
            if (!keptAlive) return undefined;
            // If keptAlive and we have stdout (even if unparseable), assume resolver tried to write a row.
            resolverWroteRow = true;
          }
        }
        if (result.status !== 0) recordResolverFailure(point, result, Date.now() - startedAt, logContext);
        // Only log resolver exit for actual failures (non-zero status or error), not for successful completions
        // and not when the resolver already wrote its own row.
        if (breakerSettings?.breaker && result.status !== 0 && !resolverWroteRow) recordResolverEnded(point, result, Date.now() - spawnedAt);
      } finally {
        // Always clean up temp dir after active mode
        if (tempDir) {
          try {
            rmSync(tempDir, { recursive: true, force: true });
          } catch {
            // Best effort
          }
        }
      }
    }
  } catch {
    // Jev logging is advisory; temp-file or spawn failures never affect hooks.
    // Clean up temp dir on any exception
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Best effort
      }
    }
  }
  return undefined;
}

// OMC_JEV_LOG_CONTEXT=1: the ids of the hook call being judged, for the Jev
// logs only (they are never sent to Jev), and the log directory for the lines
// a hook writes itself. Set once per hook process by setJevHookContext.
let hookLogContext;
let hookLogDir;
// request_id of the last request per point in this process, for applied.jsonl.
const lastRequestIds = new Map();

// The served model of this process's answered requests: by request_id where the ids travel
// (OMC_JEV_LOG_CONTEXT=1), else the last answer per point, for the applied rows' jev_model.
const modelsByRequestId = new Map();
const lastModelByPoint = new Map();

/**
 * OMC_JEV_APPLIED_LOG=1 (or `true`): a hook that acts on an active Jev answer
 * writes what the answer changed to applied.jsonl (see recordJevApplied).
 */
export function isJevAppliedLogEnabled(env = process.env) {
  return ["1", "true"].includes(String(env.OMC_JEV_APPLIED_LOG ?? "").trim().toLowerCase());
}

/**
 * Ids a hook puts into a Jev state (session_id, cwd), or nothing with
 * OMC_JEV_STATE_OMIT_IDS=1: then they reach the log only, with
 * OMC_JEV_LOG_CONTEXT=1, and are never sent to Jev. Spread it into the state.
 */
export function jevStateIds(ids) {
  return isJevStateOmitIdsEnabled(process.env) ? {} : ids;
}

/** True when this configuration can send a Jev request at all (a key or a loopback endpoint, and OMC_JEV entries or a known OMC_JEV_PROFILE). */
export function mayRequestJev(env) {
  const raw = (env.OMC_JEV || "").trim();
  const off = jevSessionStrict(env) ? raw.toLowerCase() === "off" : raw === "off";
  return jevMayAsk(env) && !off && (raw !== "" || jevProfilePoints(env).length > 0);
}

/**
 * Tell the Jev channel which hook call it judges: the hook input's
 * tool_use_id, session_id, cwd (the process's working directory when the
 * input has none), agent_id, agent_type and prompt_id. Call it once after the
 * hook input is parsed, before any recordJevShadow call. It does something
 * only with OMC_JEV_LOG_CONTEXT=1 or OMC_JEV_APPLIED_LOG=1 and a configuration
 * that can send Jev requests: it keeps the ids (OMC_JEV_LOG_CONTEXT only) and
 * resolves the Jev log directory, as the resolver does. Never throws.
 */
export async function setJevHookContext(data) {
  hookLogContext = undefined;
  hookLogDir = undefined;
  lastRequestIds.clear();
  modelsByRequestId.clear();
  lastModelByPoint.clear();
  const logContext = isJevLogContextEnabled(process.env);
  const appliedLog = isJevAppliedLogEnabled(process.env);
  // Capture context if log context is needed, or for applied logging even when Jev is off
  if (logContext || appliedLog) {
    const context = jevLogContextOf(data);
    delete context.request_id;
    if (context.cwd === undefined) {
      try {
        const cwd = process.cwd();
        context.cwd = privatePathMask(process.env)?.(cwd) ?? cwd; // hidden as the input's own cwd is
      } catch {
        // No working directory: the field is left out.
      }
    }
    // Store context for applied logging and log context (OMC_JEV_LOG_CONTEXT=1)
    if (logContext) {
      hookLogContext = context;
    }
  }
  // Resolve log directory only when Jev can be requested or when OMC_JEV_LOG_DIR is explicitly set.
  // For marker-only applied logging (Jev off, OMC_JEV_APPLIED_LOG=1), let recordJevApplied use
  // the fallbackLogDir from the payload's project so applied.jsonl goes to the right place.
  if (logContext || (appliedLog && mayRequestJev(process.env))) {
    try {
      hookLogDir = await resolveJevLogDir(process.env);
    } catch {
      // Without a log directory the hook writes no lines itself.
    }
  }
}

/** The ids of one request: the hook call's and a new request_id. Undefined without OMC_JEV_LOG_CONTEXT=1. */
function requestLogContext(point) {
  if (!isJevLogContextEnabled(process.env)) return undefined;
  const context = { ...hookLogContext, request_id: randomUUID() };
  lastRequestIds.set(point, context.request_id);
  return context;
}

/** request_id of this process's last request for the point (OMC_JEV_LOG_CONTEXT=1), to pass to a later recordJevApplied. */
export function jevLastRequestId(point) {
  return lastRequestIds.get(point);
}

/**
 * The served model of this process's last answer for the point. Capture it
 * with an answer the caller keeps for later, whose row is written only after
 * further requests for the point replaced the point's last answer, and pass
 * it to recordJevApplied as `servedModel`.
 */
export function jevLastModel(point) {
  return lastModelByPoint.get(point);
}

/**
 * Remember the served model of an answered request (the resolver result carries it without
 * OMC_JEV_ROW_TELEMETRY), for the applied rows of this process: by request_id where the result
 * echoes one, else as the point's last answer. A degraded result (no answer) remembers nothing.
 */
function rememberJevModel(point, parsed) {
  if (parsed?.mode !== "active") return;
  const model = typeof parsed.jevModel === "string" && parsed.jevModel !== "" ? parsed.jevModel : null;
  if (typeof parsed.request_id === "string") modelsByRequestId.set(parsed.request_id, model);
  lastModelByPoint.set(point, model);
}

/**
 * Record that this hook acted on an active Jev answer: one line in
 * applied.jsonl next to shadow.jsonl, {ts, point, ...ids, applied}, where
 * `applied` says what the answer changed, typically as {from, to}. Advisory
 * actions use {action: {from, to, noul}} for warning/reminder decisions and
 * the active answer's probability. Routing fields and advisory metadata are
 * accepted unchanged; this helper does not decide whether behavior changed. Call it
 * only when the answer really changed what the hook does. With
 * OMC_JEV_LOG_CONTEXT=1 the line carries the hook call's ids and the
 * request_id of this process's last request for the point, which is also in
 * that request's shadow.jsonl line; a caller that records after a later request
 * for the same point passes the earlier request's id (jevLastRequestId) as
 * `requestId`. Only with OMC_JEV_APPLIED_LOG=1; never throws.
 * The line names the served model itself (`jev_model`): the model of the point's last answer in
 * this process (by `requestId` where the ids travel), `null` when the response named none, and no
 * field at all when no request of the point was answered here (a marker-only line). An explicit
 * `servedModel` (a string or null from jevLastModel, captured with the answer the row applies)
 * replaces the point's last answer: a caller that keeps the row for later, until further requests
 * for the point have been answered, names the model of its own answer this way. `extra` holds
 * further top-level fields of the line. `fallbackLogDir` is the
 * directory used when the hook has no Jev log directory (a line written
 * without a Jev request, such as a `use` marker's).
 */
export function recordJevApplied(point, applied, requestId = lastRequestIds.get(point), extra = {}, fallbackLogDir = undefined, servedModel = undefined) {
  if (!isJevAppliedLogEnabled(process.env)) return;
  const byRequest = typeof requestId === "string" ? modelsByRequestId.get(requestId) : undefined;
  const served =
    servedModel !== undefined
      ? servedModel
      : byRequest !== undefined
        ? byRequest
        : lastModelByPoint.get(point);
  appendJevLogLine("applied.jsonl", {
    ts: new Date().toISOString(),
    point,
    ...(isJevLogContextEnabled(process.env) ? { ...hookLogContext, ...(requestId ? { request_id: requestId } : {}) } : {}),
    ...(served !== undefined ? { jev_model: served } : {}),
    ...extra,
    applied,
  }, fallbackLogDir);
}

/**
 * Append one line to a Jev log file in the hook's log directory
 * (OMC_JEV_LOG_DIR when setJevHookContext did not resolve one, else the
 * optional fallback directory), rotated like
 * the resolver's lines (OMC_JEV_LOG_MAX_MB). Every file a hook script writes
 * next to shadow.jsonl goes through this. Never throws.
 */
export function appendJevLogLine(fileName, entry, fallbackLogDir = undefined) {
  const logDir = hookLogDir || process.env.OMC_JEV_LOG_DIR || fallbackLogDir;
  if (!logDir) return;
  try {
    mkdirSync(logDir, { recursive: true });
    const path = join(logDir, fileName);
    rotateJevLog(path, resolveJevLogMaxBytes(process.env));
    appendRegularFile(path, JSON.stringify(entry) + "\n");
  } catch {
    // Best-effort logging: a logging failure must never affect the hook.
  }
}

/**
 * An active-mode resolver that the hook killed at its time limit
 * (resolver-timeout), that could not be started (resolver-spawn), or that
 * ended with a non-zero status or a signal (resolver-exit) wrote no
 * shadow-log line. With OMC_JEV_LOG_CONTEXT=1 the hook writes one for it: the
 * request's ids, mode "degraded", the reason, the exit status or signal when
 * there is one, and the time waited; no state and no answers.
 */
function recordResolverFailure(point, result, durationMs, logContext) {
  if (!logContext) return;
  const code = result?.error?.code;
  appendJevLogLine("shadow.jsonl", {
    ts: new Date().toISOString(),
    point,
    ...logContext,
    mode: "degraded",
    reason: code === "ETIMEDOUT" ? "resolver-timeout" : result?.error ? "resolver-spawn" : "resolver-exit",
    ...(isJevRowTelemetryEnabled(process.env) ? JEV_ROW_NO_ANSWER : {}),
    ...(typeof result?.status === "number" ? { status: result.status } : {}),
    ...(result?.signal ? { signal: result.signal } : {}),
    durationMs,
  });
}
