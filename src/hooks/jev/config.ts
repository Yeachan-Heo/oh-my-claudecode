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
 * - OMC_JEV_PROFILE=all-shadow: opts a set of points in, in shadow
 *   (profilePoints in scripts/lib/jev-points.mjs). The OMC_JEV entries decide the
 *   points they name, so they come after it. An unknown name adds no points.
 *   A key or a literal loopback endpoint is still required. No profile enables active.
 * - OMC_JEV_TIMEOUT_MS: per-call timeout, default 2000 (measured single-question
 *   round-trips are 465-605 ms, so a sub-second default degrades every call)
 * - OMC_JEV_BREAKER=1: circuit breaker shared by every process of the machine
 *   (opt-in; read by scripts/lib/jev-breaker.mjs, not parsed here)
 * - OMC_JEV_MAX_RPM: requests per UTC minute for the machine, by point
 *   priority (opt-in; absent = no limit; also read by jev-breaker.mjs)
 * - OMC_JEV_BREAKER_DIR: state directory of both (tests)
 * - OMC_JEV_EXCERPT_CHARS: max excerpt length sent in state, default 200
 * - OMC_JEV_EXCERPT_CHARS_<POINT>: the same limit for one point (point name
 *   upper-cased, dashes as underscores, e.g. OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING).
 *   model-routing defaults to 12000 and ignores OMC_JEV_EXCERPT_CHARS; set its
 *   own variable to change it.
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
 *   file is renamed before the next append (scripts/jev-resolve.mjs rotates it). Unset or not a canonical positive integer = no rotation
 * - OMC_JEV_LOG_CONTEXT=1: shadow-log lines carry the ids of the hook call
 *   (see scripts/jev-resolve.mjs) and a request_id, and their `jev` and
 *   confidence answer the first question only
 *
 * Per-point activation defaults to shadow. A point runs active when listed in
 * the compile-time ACTIVATED_POINTS, activated via env (point:active suffix,
 * or the `all` wildcard — see below). Promotion (ticket 07) flips entries in
 * ACTIVATED_POINTS; env activation is the user-facing one-line experiment
 * channel (ADR 03672).
 *
 * OMC_JEV entry syntax: `point` (shadow) | `point:active` (active) | `all`
 * (every registered point, shadow) | `all:active` (every point, active) |
 * `point:shadow` (shadow even under `all:active`, when it is the last entry
 * naming the point). Unknown point names are ignored.
 */

import { join } from 'node:path';

import { NAMED_ONLY_POINTS as REGISTRY_NAMED_ONLY_POINTS, profilePoints } from '../../../scripts/lib/jev-points.mjs';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { isLoopbackJevEndpoint } from '../../../scripts/lib/jev-endpoint.mjs';
import { jevProfileSelection } from '../../../scripts/lib/jev-profile.mjs';

export const JEV_DEFAULT_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

const DEFAULT_TIMEOUT_MS = 2000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Points currently promoted to active. Empty until the promotion ticket (07). */
export const ACTIVATED_POINTS: ReadonlySet<string> = new Set<string>();

/**
 * Points that `all` and `all:active` never enable: `compaction` sends more than the
 * bounded excerpts of the other points, and `delegation` and `session-routing` are asked
 * outside the hooks' own judgment path, so each needs its own entry in OMC_JEV.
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
  endpoint: string;
  /** The named endpoint profile (OMC_JEV_ENDPOINT_PROFILE or OMC_JEV_FALLBACK_PROFILE) that is used; absent when none is named or it cannot be used. */
  endpointProfile?: string | null;
  /** Why the named endpoint profile cannot be used (a code, see endpointProfileText): Jev is off while it is set. */
  endpointProfileReason?: string | null;
  /** Model named in the request body (OMC_JEV_MODEL, trimmed; default the `jev-latest` alias). */
  model: string;
  logDir: string;
}

/**
 * The part of the configuration that the state of the points and of the breaker needs. It names no directory, so
 * reading it starts no process; parseJevConfig adds the log directory, which asks git for the project root.
 */
export type JevCoreConfig = Pick<
  JevConfig,
  'apiKey' | 'masterOff' | 'points' | 'allPoints' | 'activatedPoints' | 'offPoints' | 'shadowPoints' | 'activateAll' | 'profile' | 'profileKnown' | 'endpoint' | 'endpointProfile' | 'endpointProfileReason'
>;

export function parseJevCore(env: NodeJS.ProcessEnv = process.env): JevCoreConfig {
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
  const selected = jevProfileSelection(env);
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
  return {
    ...parseJevCore(env),
    timeoutMs: positiveInt(env.OMC_JEV_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, MAX_TIMER_DELAY_MS),
    model: jevProfileSelection(env).model,
    logDir: env.OMC_JEV_LOG_DIR || join(getOmcRoot(undefined, env, warn), 'state', 'jev'),
  };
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
  if (config.offPoints.has(point)) return 'off';
  const namedOnly = NAMED_ONLY_POINTS.has(point);
  if ((namedOnly || !config.allPoints) && !config.points.has(point)) return 'off';
  if (config.shadowPoints.has(point)) return 'shadow';
  return (activated.has(point) || (!namedOnly && config.activateAll) || config.activatedPoints.has(point))
    ? 'active'
    : 'shadow';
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
