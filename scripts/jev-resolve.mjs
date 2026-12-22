#!/usr/bin/env node
/* global process, console, fetch, AbortController, setTimeout, clearTimeout, Buffer, TextDecoder */
/**
 * Jev script-side judgment channel (ADR 03671, ticket 15).
 *
 * Plain-Node hook scripts cannot import TypeScript. They consult the judgment
 * program through this one-shot child process: the caller writes one JSON
 * request to stdin and reads one JSON result from stdout.
 *
 * Request:  { point, state, questions, heuristic, permissionMode? }
 * Result:   { mode, answer, answers, confidence, durationMs, breaker? }
 * (`breaker`, only with OMC_JEV_BREAKER=1: the shared breaker {until, reason,
 * since} when it is open after this call)
 *
 * `answer` is the answer to the request's first question (the first answer
 * in server order when that name is missing). `answers` maps every question
 * name to its answer; multi-question points must read it by name, because the
 * API does not guarantee the order of the answers object.
 *
 * With OMC_JEV_LOG_CONTEXT=1 the request may also carry `context`, the ids of
 * the hook call (see jevLogContextOf). They go into the shadow-log line, the
 * result echoes `request_id`, and none of them is ever sent to Jev.
 *
 * The state is masked before it is sent or logged (lib/jev-state-mask.mjs).
 * Opt-in additions: OMC_JEV_COMPACT_PRIVATE_PATHS hides the listed paths in the
 * state and in the cwd of the log context (lib/jev-private-paths.mjs), and
 * OMC_JEV_MASK_PROSE=1 masks secrets written in prose in the state.
 *
 * mode mirrors the resolver's ResolveMode contract: off (config gates),
 * shadow (twin decides, comparison recorded), active (Jev decides), degraded
 * (a Jev call was attempted and failed - caller falls back to its twin),
 * circuit-open and cap (the shared breaker or request limit held the call
 * back - caller falls back to its twin, as for degraded).
 * The calling script computes its own heuristic twin; this child never sees
 * the twin's code. The TS resolver's request cap and circuit breaker are
 * in-process runtime - meaningless for a one-shot child and omitted here.
 * Their cross-process counterpart is opt-in: OMC_JEV_BREAKER=1 and
 * OMC_JEV_MAX_RPM=<n> share a breaker and a per-minute limit between all
 * processes through files (lib/jev-breaker.mjs); without them nothing changes.
 * Degrade-never-block: any failure exits 0 with mode:"degraded" so a hook
 * process is never killed by a Jev outage.
 *
 * The env parse below mirrors src/hooks/jev/config.ts (same contract: keys,
 * defaults, all/point:active syntax). jev-eval.mjs sets the precedent for
 * deliberate mirrors; parity with the TS parse is locked by the test suite.
 */

import { existsSync, lstatSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

import { privatePathMask, servedModelForLog } from "./lib/jev-private-paths.mjs";
import { JEV_PROFILE_NAMES, NAMED_ONLY_POINTS as REGISTRY_NAMED_ONLY_POINTS, POINT_DEFAULT_EXCERPT_CHARS as REGISTRY_POINT_DEFAULT_EXCERPT_CHARS, profilePoints } from "./lib/jev-points.mjs";
import { resolveOmcStateRoot } from "./lib/state-root.mjs";
import { appendRegularFile, readRegularFile } from "./lib/regular-file.mjs";
import { isLoopbackJevEndpoint } from "./lib/jev-endpoint.mjs";
import { jevEnvWithProfile, jevRegistryText, jevSelectionMayAsk, resolveJevProfile } from "./lib/jev-profile.mjs";

const DEFAULT_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_EXCERPT_CHARS = 200;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
// The HTTP status of an unpaid account: logged with its status even when the shared breaker is off (see scripts/jev-account-probe.mjs).
const ACCOUNT_PAYMENT_STATUS = 402;
const JEV_MODEL = "jev-latest";

function positiveInt(raw, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed <= max ? parsed : fallback;
}

/**
 * Per-point excerpt limit: OMC_JEV_EXCERPT_CHARS_<POINT>, with the point name
 * upper-cased and dashes turned into underscores (model-routing reads
 * OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING). Undefined when that variable is unset
 * or not a canonical positive integer. Mirror of excerptCharsFor in config.ts.
 */
export function pointExcerptChars(point, env = process.env) {
  const name = "OMC_JEV_EXCERPT_CHARS_" + String(point).toUpperCase().replace(/-/g, "_");
  return positiveInt(env[name], undefined);
}

/**
 * Points whose state needs more than the global default to be judged at all.
 * model-routing judges the work behind the task, which 200 characters hide.
 * loop-continuation judges whether the task is complete from the last
 * assistant message, which persistent-mode.mjs already bounds to 2000
 * characters (boundLastAssistantMessage); a 200-character cut keeps only its
 * opening. compaction judges tool results by their start and end and the
 * user's last messages (the hooks module bounds them itself, at most 4000
 * characters). task-size, skill-trigger and intent judge the user's prompt and
 * learner-extraction the assistant message; a 200-character cut keeps only
 * the opening of either. learner-extraction uses the same 2000 characters as
 * loop-continuation. Read from the judgment-point registry (lib/jev-points.mjs).
 */
const POINT_DEFAULT_EXCERPT_CHARS = REGISTRY_POINT_DEFAULT_EXCERPT_CHARS;

/**
 * Excerpt limit for one point: its own variable, else the point's default
 * (POINT_DEFAULT_EXCERPT_CHARS), else OMC_JEV_EXCERPT_CHARS, else 200.
 * The global variable does not apply to a point with its own default.
 */
export function resolveExcerptChars(point, env = process.env) {
  return (
    pointExcerptChars(point, env) ??
    (Object.hasOwn(POINT_DEFAULT_EXCERPT_CHARS, point)
      ? POINT_DEFAULT_EXCERPT_CHARS[point]
      : positiveInt(env.OMC_JEV_EXCERPT_CHARS, DEFAULT_EXCERPT_CHARS))
  );
}

const BYTES_PER_MB = 1024 * 1024;
const MAX_LOG_MB = Math.floor(Number.MAX_SAFE_INTEGER / BYTES_PER_MB);

/**
 * Size limit of one Jev log file in bytes: OMC_JEV_LOG_MAX_MB megabytes
 * (MiB). 0 when the variable is unset or not a canonical positive integer,
 * which turns rotation off. Mirror of logMaxBytes in config.ts.
 */
export function resolveJevLogMaxBytes(env = process.env) {
  return positiveInt(env.OMC_JEV_LOG_MAX_MB, 0, MAX_LOG_MB) * BYTES_PER_MB;
}

/**
 * Rotate one Jev log file before an append. A file larger than maxBytes is
 * renamed to <name>-<YYYYMMDD-HHmmss>-<pid>.jsonl (UTC) in the same directory,
 * so the append starts a new file. maxBytes 0 turns rotation off. An existing
 * target is never overwritten, and a failed rename (another process rotated
 * the file first, the file is locked) is ignored: rotation is best-effort and
 * must never cost the line being appended. Rotated files are never deleted.
 * Every writer of a Jev log file calls this right before appending.
 * Mirror of rotateJevLog in src/hooks/jev/resolver.ts.
 */
export function rotateJevLog(path, maxBytes, now = new Date()) {
  if (!(maxBytes > 0)) return;
  try {
    if (statSync(path).size <= maxBytes) return;
    const stamp = now.toISOString().replace(/\.\d+Z$/, "").replace(/[-:]/g, "").replace("T", "-");
    const target = path.replace(/\.jsonl$/, "") + "-" + stamp + "-" + process.pid + ".jsonl";
    if (!existsSync(target)) renameSync(path, target);
  } catch {
    // Missing file or failed rename: nothing to rotate, the append goes on.
  }
}

/**
 * The files of one Jev log in groups, newest group first: the live file <name>.jsonl alone, then one group per stamp of its
 * rotated archives <name>-<YYYYMMDD-HHmmss>-<pid>.jsonl (see rotateJevLog). Only files that exist; a directory that is missing
 * gives no groups, any other failure to look at the files (no permission, a path through a regular file) is thrown, so a failed
 * read is not taken for an empty log. With sinceMs, an archive is left out only when even the end of its stamp second is before
 * sinceMs: the stamp holds whole seconds, cut down from the rotation time, while sinceMs and the row times are milliseconds, so a
 * row written in the same second as the rotation is not lost. The archives of one stamp are one group, and the name gives no order
 * between them: the process ID is not a time. A reader that needs the last row of a kind reads every row of the group and takes the
 * one with the latest time (the launcher journal lookup in jev-handoff.mjs does so). Rotation never deletes, so the archives are the
 * history of the log.
 */
export function jevLogGroups(dir, name, sinceMs = 0) {
  const groups = [];
  const live = join(dir, `${name}.jsonl`);
  try { statSync(live); groups.push([live]); } catch (error) { if (error?.code !== "ENOENT") throw error; }
  let names = [];
  try { names = readdirSync(dir); } catch (error) { if (error?.code === "ENOENT") return groups; throw error; }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}-(\\d{4})(\\d{2})(\\d{2})-(\\d{2})(\\d{2})(\\d{2})-\\d+\\.jsonl$`);
  const byStamp = new Map();
  for (const entry of names) {
    const m = pattern.exec(entry);
    if (!m) continue;
    const stamp = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
    if (!(stamp + 1000 > sinceMs)) continue; // the rotation fell in [stamp, stamp + 1000 ms)
    byStamp.set(stamp, [...(byStamp.get(stamp) ?? []), join(dir, entry)]);
  }
  for (const stamp of [...byStamp.keys()].sort((a, b) => b - a)) groups.push(byStamp.get(stamp).sort());
  return groups;
}

/** The files of one Jev log, newest group first, each group flattened in the order jevLogGroups gives it. */
export function jevLogFiles(dir, name, sinceMs = 0) {
  return jevLogGroups(dir, name, sinceMs).flat();
}

/**
 * Resolve the script-side Jev timeout using the same strict contract for the
 * HTTP resolver and its synchronous active-mode parent process.
 */
export function resolveJevTimeoutMs(env = process.env, bufferMs = 0) {
  const timeoutMs = positiveInt(
    env.OMC_JEV_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
    MAX_TIMER_DELAY_MS,
  );
  const buffer =
    Number.isSafeInteger(bufferMs) && bufferMs > 0
      ? Math.min(bufferMs, MAX_TIMER_DELAY_MS)
      : 0;
  return Math.min(timeoutMs + buffer, MAX_TIMER_DELAY_MS);
}

/**
 * Mirror of serializeQuestions in src/hooks/jev/client.ts. `score` questions
 * are rejected with HTTP 422 unless their criteria are an ordered low-to-high
 * list; `choice`/`noul` take the named map unchanged (#4091).
 */
export function serializeQuestions(questions) {
  // Question names are keys from data: no prototype, so a name such as __proto__ is an entry of its own.
  const out = Object.create(null);
  for (const [name, question] of Object.entries(questions ?? {})) {
    out[name] =
      question?.type === "score" &&
      question.criteria &&
      !Array.isArray(question.criteria)
        ? { ...question, criteria: Object.values(question.criteria) }
        : question;
  }
  return out;
}

/**
 * Points that `all` and `all:active` never enable: they send more than the
 * bounded excerpts of the other points (`compaction`), or are asked outside the
 * hooks' own judgment path (`delegation` of a coordinator session,
 * `session-routing` of scripts/jev-session.mjs), so each needs its own opt-in.
 * Read from the judgment-point registry (lib/jev-points.mjs).
 */
export const NAMED_ONLY_POINTS = new Set(REGISTRY_NAMED_ONLY_POINTS);

let profileWarned = false;

/**
 * The points OMC_JEV_PROFILE opts in, in shadow: [] when the variable is unset
 * or empty. A name that is not a profile adds no points and is reported once per
 * process, as parseJevCore in src/hooks/jev/config.ts reports it. The value is not
 * printed: it may hold the API key.
 */
export function jevProfilePoints(env = process.env) {
  const profile = String(env.OMC_JEV_PROFILE ?? "").trim();
  if (profile === "") return [];
  const points = profilePoints(profile);
  if (points !== undefined) return points;
  if (!profileWarned) {
    profileWarned = true;
    if (String(env.OMC_JEV_QUIET ?? "").trim() !== "1") {
      console.error("[jev] OMC_JEV_PROFILE is not a known profile (" + JEV_PROFILE_NAMES.join(", ") + "): ignored");
    }
  }
  return [];
}

/**
 * Mirror of parseJevConfig + pointState in src/hooks/jev/config.ts. Returns
 * the tri-state decision the TS resolver makes for one point:
 * off | shadow | active.
 *
 * permissionMode is the hook input's permission_mode. In Claude Code plan
 * mode, OMC_JEV_PLAN_MODE=shadow runs opted-in points in shadow and
 * OMC_JEV_PLAN_MODE=off turns them off; any other value changes nothing.
 * Script channel only: the TS resolver receives no permission mode.
 *
 * Points in NAMED_ONLY_POINTS run only when OMC_JEV names them; `all` and
 * `all:active` leave them off and never activate them.
 */
export function parseJevEnv(point, env = process.env, permissionMode) {
  const raw = (env.OMC_JEV || "").trim();
  const strict = jevSessionStrict(env);
  if (!jevMayAsk(env) || (strict ? raw.toLowerCase() : raw) === "off") return "off";
  // The profile lists its points (shadow) before the OMC_JEV entries, which decide the points they name.
  const profile = jevProfilePoints(env);
  let sawAll = false;
  let activateAll = false;
  let active = false;
  let listed = profile.includes(point);
  let off = false;
  let explicitShadow = false; // the last entry naming this point is `point:shadow`
  for (const entry of raw.split(",")) {
    const token = entry.trim();
    if (!token) continue;
    const colon = token.lastIndexOf(":");
    const name = colon === -1 ? token : token.slice(0, colon);
    const suffix = colon === -1 ? "" : token.slice(colon + 1);
    const offSuffix = suffix.trim().toLowerCase(); // `point: off` is off, with the spaces trimmed as before
    const modifier = strict ? offSuffix : suffix.toLowerCase();
    // Strict: only active, shadow and off are modifiers; an entry with any other suffix is ignored (as parseJevCore).
    if (strict && colon !== -1 && !["active", "shadow", "off"].includes(modifier)) continue;
    const isActive = modifier === "active";
    const isOff = offSuffix === "off";
    if (name === "all") {
      if (isOff) {
        // `all:off` withdraws the wildcard instead of enabling it.
        sawAll = false;
        activateAll = false;
      } else {
        sawAll = true;
        // Strict: the last `all` entry decides, so a bare `all` clears an earlier `all:active`.
        if (isActive) activateAll = true;
        else if (strict) activateAll = false;
      }
    } else if (name === point) {
      explicitShadow = modifier === "shadow"; // `point:shadow` wins over `all:active` and over an earlier `point:active` (last entry of the name wins)
      // `point:off` turns the point off even under `all`; a later non-off entry for the point turns it back on.
      if (isOff) {
        off = true;
        active = false;
      } else {
        off = false;
        listed = true;
        // Strict: the last entry of the name decides, so a bare entry after `point:active` clears the activation.
        if (isActive) active = true;
        else if (strict) active = false;
      }
    }
  }
  if (off) return "off";
  // Retired (#5039): `all` must not switch it on either.
  if (point === "intent") return "off";
  if (NAMED_ONLY_POINTS.has(point)) {
    sawAll = false;
    activateAll = false;
  }
  if (explicitShadow) {
    activateAll = false;
    active = false;
  }
  if (!sawAll && !listed) return "off";
  if (permissionMode === "plan") {
    const planMode = (env.OMC_JEV_PLAN_MODE || "").trim();
    if (planMode === "shadow" || planMode === "off") return planMode;
  }
  if (activateAll || active) return "active";
  return "shadow";
}

/** Mirror of boundExcerpts in config.ts: recursively bound strings to max chars. */
export function boundExcerpts(value, max) {
  if (typeof value === "string")
    return value.length > max ? value.slice(0, max) : value;
  if (Array.isArray(value))
    return value.map((item) => boundExcerpts(item, max));
  if (value !== null && typeof value === "object") {
    // State keys are data (tool input, results): no prototype, so a key such as __proto__ stays an entry and sets no prototype.
    const out = Object.create(null);
    for (const [key, val] of Object.entries(value))
      out[key] = boundExcerpts(val, max);
    return out;
  }
  return value;
}

/** Mirror of validateJevResponse in client.ts. Throws on any invalid shape. */
/**
 * A logged heuristic is comparable with the logged Jev answer only when it is
 * a valid answer to the same question: the first declared question, whose
 * answer is the one logged. Anything else is logged as null (non-comparable).
 */
export function comparableHeuristic(value, questions) {
  const question = Object.values(questions ?? {})[0];
  if (!question || typeof question !== "object") return null;
  switch (question.type) {
    case "choice":
      return typeof value === "string" && Object.hasOwn(question.criteria ?? {}, value) ? value : null;
    case "noul":
      return typeof value === "boolean" ? value : null;
    case "score":
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    default:
      return null;
  }
}

export function validateJevResponse(body) {
  if (body === null || typeof body !== "object")
    throw new Error("invalid response: expected object");
  const answers = body.answers;
  if (
    answers === null ||
    typeof answers !== "object" ||
    Array.isArray(answers)
  ) {
    throw new Error("invalid response: missing answers object");
  }
  const entries = Object.entries(answers);
  if (entries.length === 0)
    throw new Error("invalid response: answers is empty");
  for (const [name, answer] of entries) {
    if (
      answer === null ||
      typeof answer !== "object" ||
      typeof answer.type !== "string"
    ) {
      throw new Error(
        'invalid response: answer "' + name + '" has no string type',
      );
    }
  }
  return body;
}

/**
 * OMC_JEV_LOG_CONTEXT=1 (or `true`): Jev log lines carry the ids of the hook
 * call, the hook scripts log resolver processes that died without a line, and
 * `jev` and `confidence` in a line belong to the first question only.
 */
export function isJevLogContextEnabled(env = process.env) {
  return ["1", "true"].includes(String(env.OMC_JEV_LOG_CONTEXT ?? "").trim().toLowerCase());
}

/**
 * OMC_JEV_STATE_OMIT_IDS=1 (or `true`): the states sent to Jev leave out the
 * ids that describe the session rather than the work: `session_id` in the
 * loop-continuation state and `cwd` in the simplifier-trigger state. Mirror
 * of isJevStateOmitIdsEnabled in src/hooks/jev/config.ts.
 */
export function isJevStateOmitIdsEnabled(env = process.env) {
  return ["1", "true"].includes(String(env.OMC_JEV_STATE_OMIT_IDS ?? "").trim().toLowerCase());
}

/**
 * OMC_JEV_ROW_TELEMETRY=1 (or `true`): the shadow-log lines carry the
 * telemetry of the classifier input and answer (the state length before and
 * after the cut, pointer fields, the questions version, the answer's model,
 * usage, usage status and cost fields). Rows without an answer carry the
 * fields of JEV_ROW_NO_ANSWER empty (null, never zero); a degraded row of the
 * resolver also has `usage` and `model` as null. Off by default: the rows keep
 * their shape.
 */
export function isJevRowTelemetryEnabled(env = process.env) {
  return ["1", "true"].includes(String(env.OMC_JEV_ROW_TELEMETRY ?? "").trim().toLowerCase());
}

/**
 * Keep only finite, non-negative token counts; null when the usage is absent
 * or is not an input/output pair. The client does not validate `usage`.
 * Port of sanitizeUsage in src/hooks/jev/resolver.ts.
 */
export function sanitizeUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const { input_tokens, output_tokens } = usage;
  const isCount = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  return isCount(input_tokens) && isCount(output_tokens) ? { input_tokens, output_tokens } : null;
}

/**
 * Telemetry fields of a row without an answer (degraded, skipped, breaker):
 * they are present with null, never zero. The hook-side writers spread it too.
 * Field names: source_chars is the state length before the resolver's cut,
 * sent_chars the length after the cut (both measured on the state as the point
 * built it, so what the secret mask replaces is not counted: it is no longer
 * the length of the state the classifier saw), cut_chars the characters the cut
 * removed, input_complete true when nothing was cut, pointer_expanded and
 * pointer_unexpanded the pointer telemetry of the request, questions_version
 * a hash of the questions sent, usage_status reported | partial | unavailable.
 */
export const JEV_ROW_NO_ANSWER = {
  source_chars: null,
  sent_chars: null,
  cut_chars: null,
  input_complete: null,
  pointer_expanded: null,
  pointer_unexpanded: null,
  questions_version: null,
  jev_model: null,
  usage_status: null,
  cost_usd: null,
  cost_basis: null,
};

function fnv(text, seed = 0x811c9dc5) {
  let hash = seed;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Hash of the questions exactly as they go out (serializeQuestions); the same two-seed FNV as the compaction log. */
export function questionsVersion(questions) {
  const text = JSON.stringify(serializeQuestions(questions ?? {}));
  return fnv(text) + fnv(text, 0x050c5d1f);
}

/** A string counts by its length, anything else by its JSON text; null and undefined count 0. */
function stateCharsOf(value) {
  if (typeof value === "string") return value.length;
  if (value === undefined || value === null) return 0;
  return JSON.stringify(value).length;
}

/** reported exactly when sanitizeUsage accepts the usage, so the two fields of one row never disagree. */
function usageStatusOf(usage) {
  if (sanitizeUsage(usage) !== null) return "reported";
  if (usage !== null && typeof usage === "object" && !Array.isArray(usage)) return "partial";
  return "unavailable";
}

/** Log field name -> the names a hook input may use for it (snake or camel case). */
const LOG_CONTEXT_FIELDS = {
  tool_use_id: ["tool_use_id", "toolUseId"],
  session_id: ["session_id", "sessionId"],
  cwd: ["cwd", "directory"],
  agent_id: ["agent_id", "agentId"],
  agent_type: ["agent_type", "agentType"],
  prompt_id: ["prompt_id", "promptId"],
  request_id: ["request_id"],
};
const LOG_CONTEXT_MAX_CHARS = 1000;

/**
 * The ids of one hook call for the Jev logs, taken from a hook input or from
 * a request's `context`: tool_use_id, session_id, cwd, agent_id, agent_type
 * (the last two only for a tool call made inside a subagent), prompt_id, and
 * request_id (set by the hook script for each request). Only non-empty
 * strings are kept, each cut to 1000 characters; anything else is left out.
 * A private path of OMC_JEV_COMPACT_PRIVATE_PATHS in cwd is hidden before the cut.
 * Mirror of jevLogContextOf in src/hooks/jev/resolver.ts.
 */
export function jevLogContextOf(source, env = process.env) {
  const context = {};
  if (!source || typeof source !== "object") return context;
  const hidePaths = privatePathMask(env);
  for (const [field, names] of Object.entries(LOG_CONTEXT_FIELDS)) {
    const value = names.map((name) => source[name]).find((candidate) => typeof candidate === "string" && candidate !== "");
    if (value !== undefined) context[field] = (field === "cwd" && hidePaths ? hidePaths(value) : value).slice(0, LOG_CONTEXT_MAX_CHARS);
  }
  return context;
}

/**
 * The Jev log directory: OMC_JEV_LOG_DIR, else state/jev under the state
 * root of the working directory. Hook scripts write their own lines next to
 * the resolver's shadow.jsonl with it.
 */
export function resolveJevLogDir(env = process.env) {
  return logDirFor(env);
}

async function logDirFor(env) {
  if (env.OMC_JEV_LOG_DIR) return env.OMC_JEV_LOG_DIR;
  const omcRoot = await resolveOmcStateRoot(process.cwd());
  return join(omcRoot, "state", "jev");
}

/** The Jev endpoint every channel sends to. Mirror of `endpoint` in config.ts. */
export function resolveJevEndpoint(env = process.env) {
  return env.OMC_JEV_ENDPOINT || DEFAULT_ENDPOINT;
}

/**
 * OMC_JEV_SESSION_STRICT=1 turns on the stricter reading of OMC_JEV in every channel (the switch of the session launcher): the suffix rule,
 * the last entry of a name deciding, and a case-insensitive `off` for the whole variable. By default the released reading runs.
 */
export function jevSessionStrict(env = process.env) {
  return String(env.OMC_JEV_SESSION_STRICT ?? "").trim() === "1";
}

/**
 * Whether a Jev request may be sent at all: a key, or a literal loopback endpoint, which needs none, of the endpoint profile
 * when one is named (jevSelectionMayAsk), else of the environment. Mirror of isJevEnabled in src/hooks/jev/config.ts (the master
 * switch is read by parseJevEnv).
 */
export function jevMayAsk(env = process.env) {
  return jevSelectionMayAsk(env);
}

/** The model the requests ask for: OMC_JEV_MODEL trimmed, else the default alias. Mirror of `model` in config.ts. */
export function resolveJevModel(env = process.env) {
  return String(env.OMC_JEV_MODEL ?? "").trim() || JEV_MODEL;
}

/**
 * The shared breaker and request limit (lib/jev-breaker.mjs) for this
 * endpoint and key: {breaker, settings}, or undefined when neither
 * OMC_JEV_BREAKER=1 nor OMC_JEV_MAX_RPM is set. The module is loaded only
 * then; a module that fails to load means no breaker, never a failed request.
 */
export async function loadJevBreaker(env = process.env) {
  if (String(env.OMC_JEV_BREAKER ?? "").trim() !== "1" && !String(env.OMC_JEV_MAX_RPM ?? "").trim()) return undefined;
  try {
    const breaker = await import("./lib/jev-breaker.mjs");
    const settings = breaker.breakerSettings(env, resolveJevEndpoint(env), env.TYPESAFE_API_KEY);
    return settings ? { breaker, settings } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The first `maxChars` characters of a failed response's body, or undefined
 * when it cannot be read within a second. The stream is read only as far as
 * needed and then cancelled. Never throws.
 */
async function readErrorBody(response, maxChars) {
  let timer;
  let reader;
  try {
    const read = async () => {
      if (typeof response.body?.getReader !== "function") return String(await response.text()).slice(0, maxChars);
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (text.length < maxChars) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      return text.slice(0, maxChars);
    };
    return await Promise.race([
      read(),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), 1000);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
    try {
      await reader?.cancel();
    } catch {
      // The body is not needed any more.
    }
  }
}

/**
 * Drop the unread rest of a failed response's body, so an endpoint that never
 * ends it cannot keep this process alive after it has printed its result
 * (an active hook waits for the process to end). Never throws.
 */
function dropBody(response) {
  try {
    response.body?.cancel().catch(() => {});
  } catch {
    // Not a real stream (a test double), or already locked: nothing to drop.
  }
}

/** A request that ran shorter than this because of the hook deadline is not counted as a missing response. */
const MIN_COUNTED_REQUEST_MS = 1000;

/**
 * Timeout of one request in the resolver process. With OMC_JEV_BREAKER=1 an
 * active hook passes the moment it kills this process, less 100 ms, in
 * OMC_JEV_HOOK_DEADLINE (epoch ms); the request then ends by that time at the
 * latest (but not within the first 200 ms), so a slow process start cannot
 * push the resolver's own timeout, which records the missing response, past
 * the kill.
 */
export function resolveRequestTimeoutMs(env = process.env, now = Date.now()) {
  const timeoutMs = resolveJevTimeoutMs(env);
  if (String(env.OMC_JEV_BREAKER ?? "").trim() !== "1") return timeoutMs;
  const deadline = Number(env.OMC_JEV_HOOK_DEADLINE);
  if (!Number.isFinite(deadline) || deadline <= 0) return timeoutMs;
  return Math.max(200, Math.min(timeoutMs, deadline - now));
}

/** The logged state of a request whose state could not be masked. */
const STATE_NOT_SENT = "[state not sent: mask failed]";
/** The logged state of a request with a string that is a secret path whole. */
const STATE_NOT_SENT_PATH = "[state not sent: secret path]";

/**
 * One diagnostic row to diag.jsonl in the Jev log directory, only with OMC_JEV_DIAG=1 (see diag in lib/jev-breaker.mjs).
 * row() builds the row and runs only with the switch on. Fail-open: a failure here never affects the request.
 */
async function writeJevDiag(env, row) {
  if (String(env.OMC_JEV_DIAG ?? "").trim() !== "1") return;
  try {
    const { diag } = await import("./lib/jev-breaker.mjs");
    diag(env, await logDirFor(env), row(), (path) => rotateJevLog(path, resolveJevLogMaxBytes(env)));
  } catch {
    // Diagnostics never affect a request.
  }
}

/**
 * Mirror of the resolver's shadow-log entry (ShadowLogEntry): the jev-eval
 * tool compares lines regardless of which side wrote them. maxBytes is the
 * rotation limit (resolveJevLogMaxBytes, from this process's environment
 * when not given); 0 appends as before.
 */
async function writeShadowLog(entry, logDir, maxBytes = resolveJevLogMaxBytes()) {
  try {
    await mkdir(logDir, { recursive: true });
    rotateJevLog(join(logDir, "shadow.jsonl"), maxBytes);
    appendRegularFile(join(logDir, "shadow.jsonl"), JSON.stringify(entry) + "\n");
  } catch {
    // Best-effort logging: a logging failure must never affect the judgment.
  }
}

/**
 * The environment with the Jev endpoint profile of OMC_JEV_ENDPOINT_PROFILE applied. The fallback profile of
 * OMC_JEV_FALLBACK_PROFILE is taken while the shared breaker of the primary endpoint is open. Without either variable the
 * environment is returned as it is.
 */
async function withEndpointProfile(env) {
  const hasPrimary = String(env.OMC_JEV_ENDPOINT_PROFILE ?? "").trim() !== "";
  const hasFallback = String(env.OMC_JEV_FALLBACK_PROFILE ?? "").trim() !== "";
  if (!hasPrimary && !hasFallback) return { env, unusable: false };
  const registryText = jevRegistryText(env);
  let chosen = resolveJevProfile(env, registryText, false);
  if (hasFallback && (await primaryBreakerOpen(env, chosen))) chosen = resolveJevProfile(env, registryText, true);
  // A named profile that cannot be used: the request is off, whatever the mode asks for (a spawn mode included).
  if (chosen.reason) return { env: jevEnvWithProfile(env, chosen), unusable: true };
  return { env: chosen.profile ? jevEnvWithProfile(env, chosen) : env, unusable: false };
}

async function primaryBreakerOpen(env, primary) {
  try {
    const breaker = await import("./lib/jev-breaker.mjs");
    return Boolean(breaker.readBreaker(breaker.breakerSettings(env, primary.endpoint, primary.key)));
  } catch {
    return false;
  }
}

/**
 * One judgment request: config gates, bounded fetch, validated response,
 * shadow-log line. Never throws - every failure degrades to mode:"degraded".
 * fetchFn is a test hook.
 */
export async function resolveRequest(
  request,
  env = process.env,
  fetchFn = fetch,
) {
  const startedAt = Date.now();
  const profiled = await withEndpointProfile(env);
  env = profiled.env;
  const mode = profiled.unusable ? "off" : request.spawnMode ?? parseJevEnv(request.point, env, request.permissionMode);
  if (mode === "off") {
    return { mode, answer: null, answers: null, confidence: undefined, durationMs: 0 };
  }
  // OMC_JEV_LOG_CONTEXT: the call's ids for every line of this request, and
  // the line's `jev` and confidence from the first question only (null when
  // Jev did not answer it).
  const logContext = isJevLogContextEnabled(env) ? jevLogContextOf(request.context, env) : undefined;
  // Secrets are masked before the state is bounded, so before it is sent or logged; a string is cut to the
  // window that is sent (plus a margin) first, so the cost of the mask does not grow with the prompt. A state
  // that cannot be masked, a string that is a secret path whole, or a missing mask module sends nothing: fail
  // closed, the caller uses its twin.
  let maskedState;
  // OMC_JEV_ROW_TELEMETRY: a row without an answer carries the telemetry fields empty (JEV_ROW_NO_ANSWER), as the
  // other degraded rows of the resolver do.
  const rowTelemetry = isJevRowTelemetryEnabled(env);
  try {
    const { maskJevState, secretProseMask } = await import("./lib/jev-state-mask.mjs");
    maskedState = maskJevState(request.state, { maxChars: resolveExcerptChars(request.point, env), hidePaths: privatePathMask(env), prose: secretProseMask(env) });
  } catch (error) {
    const omitted = error?.name === "JevStateFieldOmittedError";
    if (String(env.OMC_JEV_QUIET ?? "").trim() !== "1") {
      console.error("[jev] " + request.point + ": degraded - state not sent: " + (omitted ? "secret path" : "mask failed") + " (" + (error?.name ?? "Error") + ")");
    }
    const durationMs = Date.now() - startedAt;
    await writeShadowLog(
      {
        ts: new Date().toISOString(),
        point: request.point,
        ...logContext,
        mode: "degraded",
        state: omitted ? STATE_NOT_SENT_PATH : STATE_NOT_SENT,
        heuristic: comparableHeuristic(request.heuristic, request.questions),
        jev: null,
        answers: null,
        durationMs,
        ...(rowTelemetry ? { usage: null, model: null, ...JEV_ROW_NO_ANSWER } : {}),
        ...(request.tool_use_id ? { tool_use_id: request.tool_use_id } : {}),
      },
      await logDirFor(env),
      resolveJevLogMaxBytes(env),
    );
    return {
      mode: "degraded",
      answer: null,
      answers: null,
      ...(logContext?.request_id ? { request_id: logContext.request_id } : {}),
      confidence: undefined,
      durationMs,
      jevModel: null,
    };
  }
  // Only the state carries user text. Question definitions are static text
  // written by the hook scripts and go out whole: bounding them would cut the
  // model-routing effort instructions (295 characters) and the intent
  // criterion (209). A question must never embed user text.
  const bound = {
    state: boundExcerpts(maskedState, resolveExcerptChars(request.point, env)),
    questions: request.questions,
  };
  // OMC_JEV_ROW_TELEMETRY: lengths of the state before and after the cut, and
  // the pointer telemetry the caller sends in request.pointer as
  // {expanded, unexpanded} (false and null when it sends none). The lengths are
  // those of the state as the point built it and of its excerpt cut, so what the
  // secret mask replaces is not counted as a cut (a masked token is shorter or
  // longer than its mask, and that says nothing about what the cut removed).
  const telemetryInput = rowTelemetry
    ? {
        sourceChars: stateCharsOf(request.state),
        sentChars: stateCharsOf(boundExcerpts(request.state, resolveExcerptChars(request.point, env))),
        pointer: {
          expanded: request.pointer?.expanded === true,
          unexpanded: typeof request.pointer?.unexpanded === "string" && request.pointer.unexpanded !== "" ? request.pointer.unexpanded : null,
        },
      }
    : undefined;
  // Opt-in shared breaker and request limit: a held-back call is logged and
  // ends like a failed one (the caller uses its twin), without a fetch.
  const guard = await loadJevBreaker(env);
  let granted; // the minute's count when this request was admitted (limit only)
  if (guard) {
    const admission = guard.breaker.admitRequest(guard.settings, request.point);
    const { skip } = admission;
    granted = admission.granted;
    if (skip) {
      const durationMs = Date.now() - startedAt;
      await writeShadowLog(
        {
          ts: new Date().toISOString(),
          point: request.point,
          ...logContext,
          mode: skip.mode,
          state: bound.state,
          heuristic: comparableHeuristic(request.heuristic, request.questions),
          jev: null,
          answers: null,
          ...(rowTelemetry ? JEV_ROW_NO_ANSWER : {}),
          ...guard.breaker.skipLogFields(skip),
          durationMs,
        },
        await logDirFor(env),
        resolveJevLogMaxBytes(env),
      );
      await writeJevDiag(env, () => ({ point: request.point, event: "skip-" + skip.mode, ...logContext, ...guard.breaker.skipLogFields(skip) }));
      return {
        mode: skip.mode,
        answer: null,
        answers: null,
        ...(logContext?.request_id ? { request_id: logContext.request_id } : {}),
        confidence: undefined,
        durationMs,
        ...(skip.breaker ? { breaker: skip.breaker } : {}),
      };
    }
  }
  const controller = new AbortController();
  let timer;
  const timeoutMs = resolveRequestTimeoutMs(env);
  const timeoutPromise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("jev request timed out after " + timeoutMs + "ms"));
    }, timeoutMs);
  });
  let jevAnswer = null;
  let jevAnswers = null;
  let firstOnly = null;
  let confidence;
  let jevUsage = null; // OMC_JEV_ROW_TELEMETRY: sanitized usage of the response, null when absent
  let jevModel = null; // the response's model, private paths hidden, when the body carries one, else null
  let usageStatus = null; // OMC_JEV_ROW_TELEMETRY: reported | partial | unavailable, set when the answer came
  let answeredBody = false; // a response arrived and validated: the row and the result name the served model
  let entryMode = mode;
  // What the breaker needs to classify a failure: the HTTP status and
  // Retry-After, or that no response arrived at all (timeout, network error).
  let failure;
  let responded = false;
  try {
    const response = await Promise.race([
      fetchFn(resolveJevEndpoint(env), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // The key goes to a remote endpoint only: a literal loopback address takes none.
          ...(env.TYPESAFE_API_KEY && !isLoopbackJevEndpoint(resolveJevEndpoint(env)) ? { Authorization: "Bearer " + env.TYPESAFE_API_KEY } : {}),
        },
        body: JSON.stringify({
          state: bound.state,
          questions: serializeQuestions(bound.questions),
          model: resolveJevModel(env),
        }),
        // 'manual' hands back a 3xx reply, which is not ok: it fails the request and is never followed to another address.
        redirect: "manual",
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);
    responded = true;
    if (!response.ok) {
      if (!guard && response.status === ACCOUNT_PAYMENT_STATUS) {
        failure = { status: response.status }; // no breaker to tell, but the account probe needs the 402 in the log
      }
      if (guard) {
        const retryAfter = response.headers?.get?.("retry-after") ?? undefined;
        failure = { status: response.status, retryAfter };
        // A 429 without a usable Retry-After may state the time in its body.
        if (guard.settings.breaker && response.status === 429 && guard.breaker.retryAfterSeconds(retryAfter) === undefined) {
          failure.body = await readErrorBody(response, guard.breaker.RETRY_BODY_MAX_CHARS);
        }
      }
      // Every failed status, also with the shared breaker off: an unended body would keep this process alive.
      dropBody(response);
      throw new Error("jev request failed: HTTP " + response.status);
    }
    const body = validateJevResponse(await response.json());
    const firstQuestion = Object.keys(request.questions ?? {})[0];
    jevAnswer =
      firstQuestion !== undefined && Object.hasOwn(body.answers, firstQuestion)
        ? body.answers[firstQuestion]
        : Object.values(body.answers)[0];
    jevAnswers = body.answers;
    confidence = jevAnswer.confidence;
    if (firstQuestion !== undefined && Object.hasOwn(body.answers, firstQuestion)) firstOnly = body.answers[firstQuestion];
    // The served model is read from every answer (the shadow line and the result name it without
    // OMC_JEV_ROW_TELEMETRY); the usage fields stay behind the switch.
    answeredBody = true;
    jevModel = servedModelForLog(body.model, env);
    if (rowTelemetry) {
      jevUsage = sanitizeUsage(body.usage);
      usageStatus = usageStatusOf(body.usage);
    }
  } catch (error) {
    entryMode = "degraded";
    console.error(
      "[jev] " +
        request.point +
        ": degraded - " +
        (error instanceof Error ? error.message : String(error)),
    );
    // A request that had less than a second (a slow process start used up the rest before the hook's
    // deadline) says little about the endpoint and is not counted as a missing response.
    if (guard && !responded && timeoutMs >= Math.min(resolveJevTimeoutMs(env), MIN_COUNTED_REQUEST_MS)) failure = { noResponse: true };
  } finally {
    if (timer) clearTimeout(timer);
  }
  const durationMs = Date.now() - startedAt;
  // Tell the breaker before the log write, so concurrent callers see it at once.
  const failureClass = guard && failure ? guard.breaker.classifyFailure(failure) : undefined;
  const opened = guard && failure ? guard.breaker.recordFailure(guard.settings, failureClass, Date.now(), request.point) : undefined;
  await writeJevDiag(env, () => ({
    point: request.point,
    event: entryMode === "degraded" ? "failure" : "sent",
    ...logContext,
    ...(guard && failure ? guard.breaker.failureLogFields(guard.settings, failure, granted, failureClass) : {}),
    ...(opened ? { breaker_until: new Date(opened.until).toISOString(), breaker_reason: opened.reason, ...(opened.scope ? { breaker_scope: opened.scope } : {}) } : {}),
    ...(granted !== undefined ? { rpm_count: granted } : {}),
    durationMs,
  }));
  await writeShadowLog(
    {
      ts: new Date().toISOString(),
      point: request.point,
      ...logContext,
      mode: entryMode,
      state: bound.state,
      heuristic: comparableHeuristic(request.heuristic, request.questions),
      jev: entryMode === "degraded" ? null : logContext ? firstOnly : jevAnswer,
      answers: entryMode === "degraded" ? null : jevAnswers,
      confidence: logContext ? firstOnly?.confidence : confidence,
      durationMs,
      // A row with an answer names the served model (private paths hidden) without
      // OMC_JEV_ROW_TELEMETRY; the usage fields stay behind the switch. A row without an answer
      // carries the telemetry fields empty and gains no model field without the switch.
      ...(answeredBody || rowTelemetry ? { model: jevModel } : {}),
      ...(rowTelemetry
        ? {
            usage: jevUsage,
            ...(entryMode === "degraded"
              ? JEV_ROW_NO_ANSWER
              : {
                  source_chars: telemetryInput.sourceChars,
                  sent_chars: telemetryInput.sentChars,
                  cut_chars: Math.max(0, telemetryInput.sourceChars - telemetryInput.sentChars),
                  input_complete: telemetryInput.sourceChars === telemetryInput.sentChars,
                  pointer_expanded: telemetryInput.pointer.expanded,
                  pointer_unexpanded: telemetryInput.pointer.unexpanded,
                  questions_version: questionsVersion(bound.questions),
                  jev_model: jevModel,
                  usage_status: usageStatus,
                  cost_usd: null,
                  cost_basis: "unknown",
                }),
          }
        : {}),
      // Under the shared breaker or limit a failed request says why it failed (and the minute's count against the limit).
      ...(guard && failure ? guard.breaker.failureLogFields(guard.settings, failure, granted, failureClass) : {}),
      // Without the shared breaker a failed request adds no field, except an HTTP 402 (payment): the account probe reads it from the log.
      ...(!guard && failure?.status === ACCOUNT_PAYMENT_STATUS ? { error: { status: failure.status, kind: "http-" + failure.status } } : {}),
      ...(request.tool_use_id ? { tool_use_id: request.tool_use_id } : {}),
    },
    await logDirFor(env),
    resolveJevLogMaxBytes(env),
  );
  return {
    mode: entryMode,
    answer: entryMode === "degraded" ? null : jevAnswer,
    answers: entryMode === "degraded" ? null : jevAnswers,
    ...(logContext?.request_id ? { request_id: logContext.request_id } : {}),
    confidence,
    durationMs,
    ...(opened ? { breaker: opened } : {}),
    ...(answeredBody || rowTelemetry ? { jevModel } : {}),
  };
}

/** Read one JSON request from stdin, print one JSON result to stdout. */
export async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * Read one JSON request from a file and delete it. Used by fire-and-record
 * callers that exit immediately after spawning, where a stdin pipe would race
 * the parent's exit. The request carries raw tool input, so it must never be
 * passed on argv: /proc/<pid>/cmdline is world-readable.
 */
export function readRequestFile(path) {
  let raw;
  const dir = dirname(resolve(path));
  try {
    raw = readRegularFile(path);
  } finally {
    try {
      unlinkSync(path);
    } catch {
      // The request may already be gone or unavailable for cleanup.
    }

    try {
      const safeTmpDir = resolve(tmpdir());
      const dirBasename = basename(dir);
      const dirStats = lstatSync(dir);

      // Only remove an empty, owned Jev directory directly under os.tmpdir().
      if (
        dirname(dir) === safeTmpDir &&
        dirBasename.startsWith("omc-jev-") &&
        dirStats.isDirectory() &&
        (typeof process.getuid !== "function" ||
          dirStats.uid === process.getuid())
      ) {
        rmdirSync(dir);
      }
    } catch {
      // Best effort: temp dir cleanup is best-effort; never block on it.
    }
  }
  if (!raw) throw new Error("Failed to read request file");
  return JSON.parse(raw);
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
// Kept in a function, not top-level await: the CLI bundle (scripts/build-cli.mjs, cjs) imports this module
// through lib/jev-task-list.mjs, and esbuild rejects top-level await in cjs output.
async function runAsMain() {
  try {
    const requestFileFlag = process.argv.indexOf("--request-file");
    const requestFile =
      requestFileFlag === -1 ? undefined : process.argv[requestFileFlag + 1];
    const request = requestFile
      ? readRequestFile(requestFile)
      : await readStdinJson();
    const result = await resolveRequest(request);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(
      "[jev] " + (error instanceof Error ? error.message : String(error)),
    );
    console.log(
      JSON.stringify({
        mode: "degraded",
        answer: null,
        confidence: undefined,
        durationMs: 0,
      }),
    );
  }
}

if (isMain) {
  void runAsMain();
}
