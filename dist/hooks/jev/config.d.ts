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
 *   task-size, skill-trigger, intent, learner-extraction, loop-continuation)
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
export declare const JEV_DEFAULT_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
/** Points currently promoted to active. Empty until the promotion ticket (07). */
export declare const ACTIVATED_POINTS: ReadonlySet<string>;
/**
 * Points that `all` and `all:active` never enable: they send more than the
 * bounded excerpts of the other points (`compaction` sends tool results and
 * user messages from the conversation), or are asked outside the hooks' own
 * judgment path (`delegation` of a coordinator session, `session-routing` of
 * scripts/jev-session.mjs), so each needs its own entry in OMC_JEV.
 */
export declare const NAMED_ONLY_POINTS: ReadonlySet<string>;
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
 * The part of the configuration that the state of the points and of the breaker needs. It names no directory, so
 * reading it starts no process; parseJevConfig adds the log directory, which asks git for the project root.
 */
export type JevCoreConfig = Pick<JevConfig, 'apiKey' | 'masterOff' | 'points' | 'allPoints' | 'activatedPoints' | 'offPoints' | 'shadowPoints' | 'activateAll' | 'profile' | 'profileKnown' | 'endpoint' | 'endpointProfile' | 'endpointProfileReason'>;
export declare function parseJevCore(env?: NodeJS.ProcessEnv): JevCoreConfig;
/**
 * The whole configuration of the hooks and of `omc jev status`; the log directory defaults to the project's state.
 * `warn` receives the notice that the legacy and the centralized state directory both exist (getOmcRoot). Hooks keep the
 * default; the Jev commands pass a sink that checks the notice against the API key.
 */
export declare function parseJevConfig(env?: NodeJS.ProcessEnv, warn?: (message: string) => void): JevConfig;
/**
 * Points whose state needs more than the global default to be judged at all.
 * model-routing judges the work behind the task, which 200 characters hide.
 * loop-continuation judges whether the task is complete; the script hook
 * (scripts/persistent-mode.mjs) sends the last assistant message, which it
 * already bounds to 2000 characters, and a 200-character cut keeps only its
 * opening. Here the state carries the continuation message only.
 * compaction judges tool results by their start and end and the user's last
 * messages (hooks/jev-compaction.mjs bounds them itself, at most 4000
 * characters). task-size, skill-trigger and intent judge the user's prompt and
 * learner-extraction the assistant message; a 200-character cut keeps only
 * the opening of either. learner-extraction uses the same 2000 characters as
 * loop-continuation. The values are the registry's (scripts/lib/jev-points.mjs), which
 * hooks/jev-compaction.mjs and scripts/jev-resolve.mjs read as well.
 */
export declare const POINT_DEFAULT_EXCERPT_CHARS: Readonly<Record<string, number>>;
/**
 * Excerpt limit for one point: its own variable, else the point's default
 * (POINT_DEFAULT_EXCERPT_CHARS: model-routing, task-size, skill-trigger, intent, learner-extraction, loop-continuation, compaction), else OMC_JEV_EXCERPT_CHARS.
 * The global variable does not apply to a point with its own default.
 */
export declare function excerptCharsFor(point: string, config: JevConfig): number;
/**
 * OMC_JEV_LOG_CONTEXT=1 (or `true`): shadow-log lines carry the ids of the
 * hook call and a request_id, and their `jev` and confidence belong to the
 * first question only. Mirror of isJevLogContextEnabled in
 * scripts/jev-resolve.mjs.
 */
export declare function isJevLogContextEnabled(env?: NodeJS.ProcessEnv): boolean;
/**
 * OMC_JEV_STATE_OMIT_IDS=1 (or `true`): the states sent to Jev leave out the
 * ids that describe the session rather than the work: `session_id` in the
 * loop-continuation state and `cwd` in the simplifier-trigger state. Mirror
 * of isJevStateOmitIdsEnabled in scripts/jev-resolve.mjs.
 */
export declare function isJevStateOmitIdsEnabled(env?: NodeJS.ProcessEnv): boolean;
/**
 * Master gate: is Jev enabled at all, independent of per-point state? A key
 * enables it, and so does a literal loopback endpoint, which needs no key.
 */
export declare function isJevEnabled(config: Pick<JevCoreConfig, 'apiKey' | 'masterOff' | 'endpoint' | 'endpointProfileReason'>): boolean;
/** Why a named endpoint profile is not used, as text for `omc jev status` and `omc jev doctor` (the code names no value). */
export declare function endpointProfileText(reason: string): string;
/**
 * Tri-state for one point: off | shadow | active.
 * Config gates first (key presence, master off, opt-in incl. the `all`
 * wildcard); an enabled point is active when code-activated, env-activated
 * (union semantics: either source suffices), otherwise shadow.
 */
export declare function pointState(point: string, config: JevCoreConfig, activated?: ReadonlySet<string>): 'off' | 'shadow' | 'active';
/**
 * Recursively bound every string value to `max` chars. Applied to the state
 * sent to Jev and to the state recorded in the shadow log. Question
 * definitions are static text and are not bounded.
 */
export declare function boundExcerpts(value: unknown, max: number): unknown;
