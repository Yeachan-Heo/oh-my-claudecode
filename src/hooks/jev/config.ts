/**
 * Jev config: env contract per issue-3669 "Implementation Decisions".
 *
 * - TYPESAFE_API_KEY: authenticates Jev calls (necessary but not sufficient).
 *   Not needed, and never sent, when OMC_JEV_ENDPOINT is a literal loopback
 *   address (127.0.0.1 or [::1]); `localhost` counts as a remote address
 * - OMC_JEV=off: master switch, disables every point even with a key
 * - OMC_JEV=<point[,point...]>: explicit per-point opt-in; only these points
 *   (and the points of OMC_JEV_PROFILE) run. Unset = no points enabled unless OMC_JEV_PROFILE is set — a key alone sends nothing anywhere
 *   (zero egress by default, per the owner's data-egress review of #4058)
 * - OMC_JEV_PROFILE=evidenced|all-shadow: opts a set of points in, in shadow
 *   (profilePoints in scripts/lib/jev-points.mjs). The OMC_JEV entries decide the
 *   points they name, so they come after it. An unknown name adds no points.
 *   A key or a literal loopback endpoint is still required. No profile enables active.
 * - OMC_JEV_TIMEOUT_MS: per-call timeout, default 2000 (measured single-question
 *   round-trips are 465-605 ms, so a sub-second default degrades every call)
 * - OMC_JEV_MAX_REQUESTS: per-process request cap (0/absent = unlimited)
 * - OMC_JEV_BREAKER=1: circuit breaker shared by every process of the machine
 *   (opt-in; read by scripts/lib/jev-breaker.mjs, not parsed here)
 * - OMC_JEV_MAX_RPM: requests per UTC minute for the machine, by point
 *   priority (opt-in; absent = no limit; also read by jev-breaker.mjs)
 * - OMC_JEV_BREAKER_DIR: state directory of both (tests)
 * - OMC_JEV_EXCERPT_CHARS: max excerpt length sent in state, default 200
 * - OMC_JEV_EXCERPT_CHARS_<POINT>: the same limit for one point (point name
 *   upper-cased, dashes as underscores, e.g. OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING).
 *   model-routing defaults to 12000 and loop-continuation to 2000; both ignore
 *   OMC_JEV_EXCERPT_CHARS; set the point's own variable to change them.
 *   Points with their own default (POINT_DEFAULT_EXCERPT_CHARS: model-routing,
 *   intent, learner-extraction, loop-continuation)
 *   ignore OMC_JEV_EXCERPT_CHARS; set the point's own variable to change them.
 * - OMC_JEV_ENDPOINT: address of the Jev API (default JEV_DEFAULT_ENDPOINT);
 *   base URL overlay for stub servers and tests. TYPESAFE_API_KEY is sent as
 *   a bearer token, except to a literal loopback address (no key is sent there).
 * - OMC_JEV_ENDPOINT_PROFILE: name of a kind "jev" profile in the endpoint
 *   registry (endpoints.jsonc, scripts/lib/endpoint-profiles.mjs); its address,
 *   model and key slot replace OMC_JEV_ENDPOINT, OMC_JEV_MODEL and the key.
 *   OMC_JEV_FALLBACK_PROFILE: the profile taken while the shared breaker of the
 *   primary endpoint is open (the script and hook paths read that breaker; this
 *   config reads the primary only). See scripts/lib/jev-profile.mjs.
 * - OMC_JEV_MODEL: model named in the request body, default the `jev-latest`
 *   alias. Surrounding whitespace is trimmed; absent or empty asks for the
 *   default. Pin a version instead of the alias when a threshold is tuned to
 *   one version.
 * - OMC_JEV_LOG_DIR: directory of the Jev logs, default state/jev under the
 *   state root; the hook scripts write their own logs there too
 * - OMC_JEV_LOG_MAX_MB: size limit in MiB of each Jev log file; a larger
 *   file is renamed before the next append (see rotateJevLog in
 *   resolver.ts). Unset or not a canonical positive integer = no rotation
 * - OMC_JEV_LOG_CONTEXT=1: shadow-log lines carry the ids of the hook call
 *   (ResolveJudgmentArgs.logContext) and a request_id, and their `jev` and
 *   confidence answer the first question only (see isJevLogContextEnabled)
 * - OMC_JEV_STATE_OMIT_IDS=1: loop-continuation and simplifier-trigger send
 *   their state without session_id and cwd (see isJevStateOmitIdsEnabled)
 * - OMC_JEV_QUIET=1: silence the env-activation stderr warning (hook
 *   processes are one-shot, so warn-once-per-process degrades to warn-every)
 *
 * Per-point activation defaults to shadow. A point runs active when listed in
 * the compile-time ACTIVATED_POINTS, activated via env (point:active suffix,
 * or the `all` wildcard — see below), or when the caller forces mode: 'active'
 * on a single resolveJudgment call. Promotion (ticket 07) flips entries in
 * ACTIVATED_POINTS; env activation is the user-facing one-line experiment
 * channel (ADR 03672).
 *
 * OMC_JEV entry syntax: `point` (shadow) | `point:active` (active) | `all`
 * (every registered point, shadow) | `all:active` (every point, active) |
 * `point:shadow` (shadow even under `all:active`, when it is the last entry
 * naming the point). Unknown point names are ignored.
 */

import { join } from 'node:path';

import { NAMED_ONLY_POINTS as REGISTRY_NAMED_ONLY_POINTS, POINT_DEFAULT_EXCERPT_CHARS as REGISTRY_POINT_DEFAULT_EXCERPT_CHARS, profilePoints } from '../../../scripts/lib/jev-points.mjs';
import { getGitTopLevel, getOmcRoot } from '../../lib/worktree-paths.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { isLoopbackJevEndpoint } from '../../../scripts/lib/jev-endpoint.mjs';
import { externalLlmDisabled } from '../../../scripts/lib/external-llm.mjs';
import { jevProfileSelection } from '../../../scripts/lib/jev-profile.mjs';

export const JEV_DEFAULT_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_EXCERPT_CHARS = 200;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const BYTES_PER_MB = 1024 * 1024;
const MAX_LOG_MB = Math.floor(Number.MAX_SAFE_INTEGER / BYTES_PER_MB);

/** Points currently promoted to active. Empty until the promotion ticket (07). */
export const ACTIVATED_POINTS: ReadonlySet<string> = new Set<string>();

/**
 * Points that `all` and `all:active` never enable: they are asked outside the hooks' own
 * judgment path (`delegation` of a coordinator session, `session-routing` of
 * scripts/jev-session.mjs), so each needs its own entry in OMC_JEV.
 */
export const NAMED_ONLY_POINTS: ReadonlySet<string> = new Set<string>(REGISTRY_NAMED_ONLY_POINTS);

export interface JevConfig {
  apiKey: string | null;
  masterOff: boolean;
  /** Explicit per-point opt-in; empty = no points enabled. */
  points: ReadonlySet<string>;
  /** `all` wildcard: every registered point is opted in. */
  allPoints: boolean;
  /** Points activated via env (`point:active` entries). */
  activatedPoints: ReadonlySet<string>;
  /** Points named `point:off` (a later non-off entry for the point turns it back on): off even under `all` or `all:active`. */
  offPoints: ReadonlySet<string>;
  /** Points whose last entry is `point:shadow`: shadow even under `all:active` or an earlier `point:active`. */
  shadowPoints: ReadonlySet<string>;
  /** `all:active`: every opted-in point is active. */
  activateAll: boolean;
  /** OMC_JEV_PROFILE as set (trimmed); null when unset or empty. */
  profile: string | null;
  /** Whether `profile` names a known profile. An unknown one adds no points. */
  profileKnown: boolean;
  timeoutMs: number;
  /** 0 = unlimited. */
  maxRequests: number;
  excerptChars: number;
  /** OMC_JEV_EXCERPT_CHARS_<POINT> overrides, keyed by the upper-cased variable suffix. */
  pointExcerptChars: Readonly<Record<string, number>>;
  endpoint: string;
  /** The named endpoint profile (OMC_JEV_ENDPOINT_PROFILE or OMC_JEV_FALLBACK_PROFILE) that is used; absent when none is named or it cannot be used. */
  endpointProfile?: string | null;
  /** Why the named endpoint profile cannot be used (a code, see endpointProfileText): Jev is off while it is set. */
  endpointProfileReason?: string | null;
  /** Model named in the request body (OMC_JEV_MODEL, trimmed; default the `jev-latest` alias). */
  model: string;
  logDir: string;
  /** Rotation limit of each log file in bytes (OMC_JEV_LOG_MAX_MB); 0 = no rotation. */
  logMaxBytes: number;
  /** OMC_JEV_LOG_CONTEXT=1: call ids in log lines, first-question `jev` (isJevLogContextEnabled). */
  logContext: boolean;
}

/**
 * The part of the configuration that the state of the points and of the breaker needs. It starts no process: the project root
 * comes in as `projectRoot` (parseJevConfig resolves it once). Without one, the project file of the process directory counts.
 */
export type JevCoreConfig = Pick<
  JevConfig,
  'apiKey' | 'masterOff' | 'points' | 'allPoints' | 'activatedPoints' | 'offPoints' | 'shadowPoints' | 'activateAll' | 'profile' | 'profileKnown' | 'endpoint' | 'endpointProfile' | 'endpointProfileReason'
>;

/**
 * security.disableExternalLLM or OMC_SECURITY=strict: the project file of `projectRoot` (of the process directory without one),
 * the user config and the environment, as externalLlmDisabled reads them.
 */
function externalLlmOff(projectRoot: string | undefined, env: NodeJS.ProcessEnv): boolean {
  return isExternalLLMDisabled(projectRoot) || externalLlmDisabled(projectRoot ?? process.cwd(), env);
}

export function parseJevCore(env: NodeJS.ProcessEnv = process.env, projectRoot?: string): JevCoreConfig {
  const raw = env.OMC_JEV?.trim();
  // OMC_JEV_SESSION_STRICT=1 turns on the stricter reading (the same switch as scripts/jev-resolve.mjs jevSessionStrict): see the entries below.
  const strict = env.OMC_JEV_SESSION_STRICT?.trim() === '1';
  const masterOff = strict ? raw?.toLowerCase() === 'off' : raw === 'off';
  const points = new Set<string>();
  const activatedPoints = new Set<string>();
  const offPoints = new Set<string>();
  const shadowPoints = new Set<string>();
  let allPoints = false;
  let activateAll = false;
  // The profile opts its points in, in shadow, before the OMC_JEV entries: an entry naming one of them decides it.
  const profile = env.OMC_JEV_PROFILE?.trim() || null;
  const profileNames = profile === null ? undefined : profilePoints(profile);
  if (!masterOff) for (const name of profileNames ?? []) points.add(name);
  if (raw && !masterOff) {
    for (const entry of raw.split(',')) {
      const token = entry.trim();
      if (!token) continue;
      const colon = token.lastIndexOf(':');
      const name = colon === -1 ? token : token.slice(0, colon);
      const suffix = colon === -1 ? '' : token.slice(colon + 1);
      const offSuffix = suffix.trim().toLowerCase(); // `point: off` is off, with the spaces trimmed as before
      const modifier = strict ? offSuffix : suffix.toLowerCase();
      // Strict: only active, shadow and off are modifiers; an entry with any other suffix is ignored.
      if (strict && colon !== -1 && !['active', 'shadow', 'off'].includes(modifier)) continue;
      if (name === 'intent') continue;
      const isActive = modifier === 'active';
      const isOff = offSuffix === 'off';
      const isShadow = modifier === 'shadow';
      if (name === 'all') {
        if (isOff) {
          // `all:off` withdraws the wildcard instead of enabling it.
          allPoints = false;
          activateAll = false;
        } else {
          allPoints = true;
          if (isActive) activateAll = true;
          // Strict: the last `all` entry decides, so a bare `all` or `all:shadow` clears an earlier `all:active`.
          else if (strict) activateAll = false;
        }
      } else if (isOff) {
        points.delete(name);
        activatedPoints.delete(name);
        shadowPoints.delete(name);
        offPoints.add(name);
      } else {
        offPoints.delete(name);
        points.add(name);
        // Strict: the last entry of the name wins, so a bare or `point:shadow` entry as the last one clears an earlier activation;
        // a `point:shadow` entry as the last one pins the point to shadow in both readings.
        if (isActive) activatedPoints.add(name);
        else if (strict) activatedPoints.delete(name);
        if (isShadow) shadowPoints.add(name);
        else shadowPoints.delete(name);
      }
    }
  }
  const selected = jevProfileSelection(env, externalLlmOff(projectRoot, env));
  return {
    apiKey: selected.key || null,
    masterOff,
    points,
    allPoints,
    activatedPoints,
    offPoints,
    shadowPoints,
    activateAll,
    profile,
    profileKnown: profileNames !== undefined,
    endpoint: selected.endpoint,
    endpointProfile: selected.profile ?? null,
    endpointProfileReason: selected.reason ?? null,
  };
}

/**
 * The whole configuration of the hooks and of `omc jev status`; the log directory defaults to the project's state.
 * `warn` receives the notice that the legacy and the centralized state directory both exist (getOmcRoot). Hooks keep the
 * default; the Jev commands pass a sink that checks the notice against the API key.
 */
export function parseJevConfig(env: NodeJS.ProcessEnv = process.env, warn?: (message: string) => void): JevConfig {
  // The git top level of the working directory, or the directory itself outside git: the same root as `omc infer` reads.
  const projectRoot = getGitTopLevel() ?? process.cwd();
  const pointExcerptChars: Record<string, number> = {};
  for (const [key, value] of Object.entries(env)) {
    const match = /^OMC_JEV_EXCERPT_CHARS_([A-Z0-9_]+)$/.exec(key);
    const parsed = match ? positiveInt(value, 0) : 0;
    if (match && parsed > 0) pointExcerptChars[match[1]] = parsed;
  }
  return {
    ...parseJevCore(env, projectRoot),
    timeoutMs: positiveInt(env.OMC_JEV_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, MAX_TIMER_DELAY_MS),
    maxRequests: positiveInt(env.OMC_JEV_MAX_REQUESTS, 0),
    excerptChars: positiveInt(env.OMC_JEV_EXCERPT_CHARS, DEFAULT_EXCERPT_CHARS),
    pointExcerptChars,
    model: jevProfileSelection(env, externalLlmOff(projectRoot, env)).model,
    logDir: env.OMC_JEV_LOG_DIR || join(getOmcRoot(undefined, env, warn), 'state', 'jev'),
    logMaxBytes: positiveInt(env.OMC_JEV_LOG_MAX_MB, 0, MAX_LOG_MB) * BYTES_PER_MB,
    logContext: isJevLogContextEnabled(env),
  };
}

/**
 * Points whose state needs more than the global default to be judged at all.
 * model-routing judges the work behind the task, which 200 characters hide.
 * loop-continuation judges whether the task is complete; the script hook
 * (scripts/persistent-mode.mjs) sends the last assistant message, which it
 * already bounds to 2000 characters, and a 200-character cut keeps only its
 * opening. Here the state carries the continuation message only.
 * intent judges the user's prompt and
 * learner-extraction the assistant message; a 200-character cut keeps only
 * the opening of either. learner-extraction uses the same 2000 characters as
 * loop-continuation. The values are the registry's (scripts/lib/jev-points.mjs), which
 * scripts/jev-resolve.mjs reads as well.
 */
export const POINT_DEFAULT_EXCERPT_CHARS: Readonly<Record<string, number>> = REGISTRY_POINT_DEFAULT_EXCERPT_CHARS;

/**
 * Excerpt limit for one point: its own variable, else the point's default
 * (POINT_DEFAULT_EXCERPT_CHARS: model-routing, intent, learner-extraction, loop-continuation), else OMC_JEV_EXCERPT_CHARS.
 * The global variable does not apply to a point with its own default.
 */
export function excerptCharsFor(point: string, config: JevConfig): number {
  return (
    config.pointExcerptChars[point.toUpperCase().replace(/-/g, '_')] ??
    (Object.hasOwn(POINT_DEFAULT_EXCERPT_CHARS, point)
      ? POINT_DEFAULT_EXCERPT_CHARS[point]
      : config.excerptChars)
  );
}

/**
 * OMC_JEV_LOG_CONTEXT=1 (or `true`): shadow-log lines carry the ids of the
 * hook call and a request_id, and their `jev` and confidence belong to the
 * first question only. Mirror of isJevLogContextEnabled in
 * scripts/jev-resolve.mjs.
 */
export function isJevLogContextEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['1', 'true'].includes(String(env.OMC_JEV_LOG_CONTEXT ?? '').trim().toLowerCase());
}

/**
 * OMC_JEV_STATE_OMIT_IDS=1 (or `true`): the states sent to Jev leave out the
 * ids that describe the session rather than the work: `session_id` in the
 * loop-continuation state and `cwd` in the simplifier-trigger state. Mirror
 * of isJevStateOmitIdsEnabled in scripts/jev-resolve.mjs.
 */
export function isJevStateOmitIdsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['1', 'true'].includes(String(env.OMC_JEV_STATE_OMIT_IDS ?? '').trim().toLowerCase());
}

/**
 * Master gate: is Jev enabled at all, independent of per-point state? A key
 * enables it, and so does a literal loopback endpoint, which needs no key.
 */
export function isJevEnabled(config: Pick<JevCoreConfig, 'apiKey' | 'masterOff' | 'endpoint' | 'endpointProfileReason'>): boolean {
  return (config.apiKey !== null || isLoopbackJevEndpoint(config.endpoint)) && !config.masterOff && !config.endpointProfileReason;
}

/** Why a named endpoint profile is not used, as text for `omc jev status` and `omc jev doctor` (the code names no value). */
export function endpointProfileText(reason: string): string {
  switch (reason) {
    case 'no_registry':
      return 'the endpoint profiles file does not exist (OMC_ENDPOINT_PROFILES_FILE, else endpoints.jsonc in the config directory)';
    case 'profile_missing':
      return 'the profile is not defined in the endpoint profiles file';
    case 'profile_kind':
      return 'the profile is not of kind "jev"';
    case 'registry_invalid':
      return 'the endpoint profiles file or the profile is invalid';
    case 'key_pool_ambiguous':
      return 'the profile has no keySlots and two or more OMC_ENDPOINT_KEY_n are set';
    case 'external_llm_disabled':
      return 'external LLM use is disabled (security.disableExternalLLM or OMC_SECURITY=strict) and the endpoint is not a literal loopback address';
    default:
      return `the profile cannot be used (${reason})`;
  }
}

/**
 * Tri-state for one point: off | shadow | active.
 * Config gates first (key presence, master off, opt-in incl. the `all`
 * wildcard); an enabled point is active when code-activated, env-activated
 * (union semantics: either source suffices), otherwise shadow.
 */
export function pointState(
  point: string,
  config: JevCoreConfig,
  activated: ReadonlySet<string> = ACTIVATED_POINTS,
): 'off' | 'shadow' | 'active' {
  if (!isJevEnabled(config)) return 'off';
  // Retired (#5039): `all` must not switch it on either.
  if (point === 'intent' || config.offPoints.has(point)) return 'off';
  const namedOnly = NAMED_ONLY_POINTS.has(point);
  if ((namedOnly || !config.allPoints) && !config.points.has(point)) return 'off';
  if (config.shadowPoints.has(point)) return 'shadow';
  return (activated.has(point) || (!namedOnly && config.activateAll) || config.activatedPoints.has(point))
    ? 'active'
    : 'shadow';
}

/**
 * Recursively bound every string value to `max` chars. Applied to the state
 * sent to Jev and to the state recorded in the shadow log. Question
 * definitions are static text and are not bounded.
 */
export function boundExcerpts(value: unknown, max: number): unknown {
  if (typeof value === 'string') {
    return value.length > max ? value.slice(0, max) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => boundExcerpts(item, max));
  }
  if (value !== null && typeof value === 'object') {
    // State keys are data: no prototype, so a key such as __proto__ stays an entry of its own.
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, val] of Object.entries(value)) {
      out[key] = boundExcerpts(val, max);
    }
    return out;
  }
  return value;
}

function positiveInt(
  raw: string | undefined,
  fallback: number,
  max: number = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed <= max ? parsed : fallback;
}
