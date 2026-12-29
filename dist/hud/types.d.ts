/**
 * OMC HUD Type Definitions
 *
 * Type definitions for the HUD state, configuration, and rendering.
 */
import type { AutopilotStateForHud } from './elements/autopilot.js';
import type { ApiKeySource } from './elements/api-key-source.js';
import type { SessionSummaryState } from './elements/session-summary.js';
import type { PayloadEstimate } from './payload-estimate.js';
import type { CostForecastView } from './cost-forecast.js';
import type { MissionBoardConfig, MissionBoardState } from './mission-board.js';
import type { JevLiveState } from '../hooks/jev/live-state.js';
import type { AccountPoolView } from './accounts-pool.js';
import type { AttentionCache } from '../features/attention/index.js';
import type { AgentKind, IncomingAgentMessage } from './agent-kind.js';
export type { AutopilotStateForHud, ApiKeySource, SessionSummaryState };
export interface BackgroundTask {
    id: string;
    description: string;
    agentType?: string;
    startedAt: string;
    completedAt?: string;
    status: 'running' | 'completed' | 'failed';
    startTime?: string;
    exitCode?: number;
}
export interface OmcHudState {
    timestamp: string;
    backgroundTasks: BackgroundTask[];
    /** Persisted session start time to survive tail-parsing resets */
    sessionStartTimestamp?: string;
    /** Session ID that owns the persisted sessionStartTimestamp */
    sessionId?: string;
    /** Timestamp of last user prompt submission (ISO 8601) */
    lastPromptTimestamp?: string;
}
export interface StatuslineStdin {
    /** Transcript path for parsing conversation history */
    transcript_path?: string;
    /**
     * Claude Code version, e.g. "2.1.232". Claude Code puts this in every
     * statusline payload; it is the version the session is actually running, and
     * it is what the usage API's User-Agent must name (see buildUserAgent).
     */
    version?: string;
    /** Current working directory */
    cwd?: string;
    /** Session identifier provided by Claude Code for HUD cache scoping */
    session_id?: string;
    /** Model information from Claude Code statusline stdin */
    model?: {
        id?: string;
        display_name?: string;
    };
    /** Effort level from Claude Code statusline stdin */
    effort?: {
        level?: string;
    };
    /** Context window metrics from Claude Code statusline stdin */
    context_window?: {
        context_window_size?: number;
        total_input_tokens?: number;
        used_percentage?: number;
        current_usage?: {
            input_tokens?: number;
            cache_creation_input_tokens?: number;
            cache_read_input_tokens?: number;
        };
    };
    /** Session cost from Claude Code statusline stdin (estimate at catalog prices; restarts at /clear) */
    cost?: {
        total_cost_usd?: number;
    };
    /** Rate limits from Claude Code statusline stdin */
    rate_limits?: {
        five_hour?: {
            used_percentage?: number;
            resets_at?: number | string;
        };
        seven_day?: {
            used_percentage?: number;
            resets_at?: number | string;
        };
    };
}
export interface TodoItem {
    content: string;
    status: 'pending' | 'in_progress' | 'completed' | 'abandoned';
    activeForm?: string;
}
export interface ActiveAgent {
    id: string;
    type: string;
    model?: string;
    /** Native Claude Code teammate name when spawned with Agent/Task name="..." */
    name?: string;
    description?: string;
    status: 'running' | 'completed';
    startTime: Date;
    endTime?: Date;
    /**
     * Which mechanism owns this agent (issue #3666). Deterministically derived
     * from the spawning tool call: named spawns are teammates, unnamed spawns
     * are subagents. Absent on legacy data that predates this field.
     */
    kind?: AgentKind;
    /**
     * Session id that issued the spawning tool call, when observable. Absent for
     * legacy transcripts or when the spawner cannot be determined.
     */
    spawnedBy?: string;
}
export interface SkillInvocation {
    name: string;
    args?: string;
    timestamp: Date;
}
export interface PendingPermission {
    toolName: string;
    targetSummary: string;
    timestamp: Date;
}
export interface ThinkingState {
    active: boolean;
    lastSeen?: Date;
}
export interface SessionHealth {
    durationMinutes: number;
    messageCount: number;
    health: 'healthy' | 'warning' | 'critical';
}
export interface LastRequestTokenUsage {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
}
export interface TranscriptData {
    agents: ActiveAgent[];
    /**
     * Classified incoming agent wrapper messages observed in the transcript
     * (issue #3666). Each entry identifies the sender's kind and identity from
     * the wrapper's own attributes with the payload redacted. Never populated
     * from tool_result content, so agent outputs cannot spoof a message.
     */
    incomingMessages?: IncomingAgentMessage[];
    todos: TodoItem[];
    sessionStart?: Date;
    lastActivatedSkill?: SkillInvocation;
    pendingPermission?: PendingPermission;
    thinkingState?: ThinkingState;
    lastRequestTokenUsage?: LastRequestTokenUsage;
    sessionTotalTokens?: number;
    toolCallCount: number;
    agentCallCount: number;
    skillCallCount: number;
    /** Name of the last tool_use block seen in transcript */
    lastToolName: string | null;
}
export interface RalphStateForHud {
    active: boolean;
    iteration: number;
    maxIterations: number;
    prdMode?: boolean;
    currentStoryId?: string;
}
export interface PrdStateForHud {
    currentStoryId: string | null;
    completed: number;
    total: number;
}
export interface RateLimits {
    /** 5-hour rolling window usage percentage (0-100) - all models combined; absent when provider omitted this bucket */
    fiveHourPercent?: number;
    /** Weekly usage percentage (0-100) - all models combined (undefined if not applicable) */
    weeklyPercent?: number;
    /** When the 5-hour limit resets (null if unavailable) */
    fiveHourResetsAt?: Date | null;
    /** When the weekly limit resets (null if unavailable) */
    weeklyResetsAt?: Date | null;
    /** Sonnet-specific weekly usage percentage (0-100), if available from API */
    sonnetWeeklyPercent?: number;
    /** Sonnet weekly reset time */
    sonnetWeeklyResetsAt?: Date | null;
    /** Opus-specific weekly usage percentage (0-100), if available from API */
    opusWeeklyPercent?: number;
    /** Opus weekly reset time */
    opusWeeklyResetsAt?: Date | null;
    /**
     * Weekly scoped per-model quotas from `limits[]` (`kind: "weekly_scoped"`) that
     * did not map onto the recognized Sonnet/Opus families above — e.g. new/unnamed
     * tiers such as "Fable". Rendered generically so new tiers don't need a source
     * release (see issue #3576). Deduped by normalized `scope.model.display_name`.
     */
    scopedWeeklyBuckets?: Array<{
        /** Stable identifier for the bucket: `scope.model.id` when present, else the normalized display name */
        id: string;
        /** Display label as returned by the API (e.g. "Fable") */
        label: string;
        /** Usage percentage (0-100) */
        percent: number;
        /** When this bucket resets (null if unavailable) */
        resetsAt: Date | null;
        /** Whether the API flagged this bucket as the currently-active/limiting one */
        isActive: boolean;
    }>;
    /** Monthly usage percentage (0-100), if available from API */
    monthlyPercent?: number;
    /** When the monthly limit resets (null if unavailable) */
    monthlyResetsAt?: Date | null;
    /** Extra (metered) usage percentage (0-100), derived from spent/limit or API utilization */
    extraUsagePercent?: number;
    /** Extra usage amount spent in USD */
    extraUsageSpentUsd?: number;
    /** Extra usage limit in USD */
    extraUsageLimitUsd?: number;
    /** When the extra usage period resets (null if unavailable) */
    extraUsageResetsAt?: Date | null;
    /** Enterprise billing-period cumulative spend in USD */
    enterpriseSpentUsd?: number;
    /** Enterprise monthly limit in USD (null = unlimited) */
    enterpriseLimitUsd?: number | null;
    /** Enterprise billing utilization (0-100), only set when monthly_limit is a positive number */
    enterpriseUtilization?: number;
    /** Enterprise billing currency (e.g. 'USD') */
    enterpriseCurrency?: string;
    /** Minor-unit exponent for the billing currency (USD=2, JPY=0, BHD=3); how many decimals to render */
    enterpriseDecimalPlaces?: number;
    /** When the enterprise billing period resets (null if unavailable or not returned by API) */
    enterpriseResetsAt?: Date | null;
}
/**
 * Categorized error reasons for API usage fetch failures.
 * - 'network': Network error or timeout
 * - 'auth': Authentication failure (token expired, refresh failed)
 * - 'no_credentials': No OAuth credentials available (expected for API key users)
 */
export type UsageErrorReason = 'network' | 'timeout' | 'http' | 'auth' | 'no_credentials' | 'rate_limited';
/**
 * Result of fetching usage data from the API.
 * - rateLimits: The rate limit data (null if no data available)
 * - error: Set when the API call fails (undefined on success or no credentials)
 */
export interface UsageResult {
    rateLimits: RateLimits | null;
    /** Error reason when API call fails (undefined on success or no credentials) */
    error?: UsageErrorReason;
    /** True when serving cached data that may be outdated (429 or lock contention) */
    stale?: boolean;
}
/**
 * Custom rate limit provider configuration.
 * Set omcHud.rateLimitsProvider.type = 'custom' to enable.
 */
export interface RateLimitsProviderConfig {
    type: 'custom';
    /** Shell command string or argv array to execute */
    command: string | string[];
    /** Execution timeout in milliseconds (default: 800) */
    timeoutMs?: number;
    /** Optional bucket IDs to display; shows all buckets when omitted */
    periods?: string[];
    /** Percent usage threshold above which resetsAt is shown (default: 85) */
    resetsAtDisplayThresholdPercent?: number;
}
/** Usage expressed as a 0-100 percent value */
export interface BucketUsagePercent {
    type: 'percent';
    value: number;
}
/** Usage expressed as consumed credits vs. limit */
export interface BucketUsageCredit {
    type: 'credit';
    used: number;
    limit: number;
}
/** Usage expressed as a pre-formatted string (resetsAt always hidden) */
export interface BucketUsageString {
    type: 'string';
    value: string;
}
export type CustomBucketUsage = BucketUsagePercent | BucketUsageCredit | BucketUsageString;
/** A single rate limit bucket returned by the custom provider command */
export interface CustomBucket {
    id: string;
    label: string;
    usage: CustomBucketUsage;
    /** ISO 8601 reset time; only shown when usage crosses resetsAtDisplayThresholdPercent */
    resetsAt?: string;
}
/** The JSON object a custom provider command must print to stdout */
export interface CustomProviderOutput {
    version: 1;
    generatedAt: string;
    buckets: CustomBucket[];
}
/**
 * Result of executing (or loading from cache) the custom rate limit provider.
 * Passed directly to the HUD render context.
 */
export interface CustomProviderResult {
    buckets: CustomBucket[];
    /** True when using the last-known-good cached value after a command failure */
    stale: boolean;
    /** Error message when command failed and no cache is available */
    error?: string;
}
/** A report_metric chart as the HUD reads it: a title and its rows. */
export interface MetricChart {
    title: string;
    rows: Array<{
        label: string;
        value: number;
    }>;
}
/** The charts of one agent of the session ("main" is the main thread). */
export interface AgentMetricCharts {
    agent: string;
    updated_at: number;
    charts: MetricChart[];
}
export interface HudRenderContext {
    /** Context window percentage (0-100) */
    contextPercent: number;
    /** Stable display scope for context smoothing (e.g. session/worktree key) */
    contextDisplayScope?: string | null;
    /** Model display name from Claude Code statusline stdin; null when unavailable */
    modelName: string | null;
    /** Raw model id from Claude Code statusline stdin; used when full model format is requested */
    modelId?: string | null;
    /** Effort level from Claude Code statusline stdin; null when unavailable */
    effortLevel?: string | null;
    /** Ralph loop state */
    ralph: RalphStateForHud | null;
    /** PRD state */
    prd: PrdStateForHud | null;
    /** Autopilot state */
    autopilot: AutopilotStateForHud | null;
    /** Active subagents from transcript */
    activeAgents: ActiveAgent[];
    /** Todo list from transcript */
    todos: TodoItem[];
    /** Cost forecast for the rest of the run; null when the element is off or has no data */
    costForecast?: CostForecastView | null;
    /** Background tasks from HUD state */
    backgroundTasks: BackgroundTask[];
    /** Working directory */
    cwd: string;
    /** Mission-board snapshot (opt-in) */
    missionBoard?: MissionBoardState | null;
    /** report_metric charts of this session, per agent (read only when elements.metrics is on) */
    metricCharts?: AgentMetricCharts[] | null;
    /** true in the watch loop: report_metric charts show every row, not one line per chart */
    metricsDetailed?: boolean;
    /** Last activated skill from transcript */
    lastSkill: SkillInvocation | null;
    /** Rate limits result from built-in Anthropic/z.ai providers (includes error state) */
    rateLimitsResult: UsageResult | null;
    /** Error reason when built-in rate limit API call fails (undefined on success or no credentials) */
    rateLimitsError?: UsageErrorReason;
    /** Custom rate limit buckets from rateLimitsProvider command (null when not configured) */
    customBuckets: CustomProviderResult | null;
    /** Pending permission state (heuristic-based) */
    pendingPermission: PendingPermission | null;
    /** Extended thinking state */
    thinkingState: ThinkingState | null;
    /** Session health metrics */
    sessionHealth: SessionHealth | null;
    /** Session ID from Claude Code statusline stdin */
    sessionId?: string | null;
    /** Last-request token usage parsed from transcript message.usage */
    lastRequestTokenUsage?: LastRequestTokenUsage | null;
    /** Session token total (input + output) when transcript parsing is reliable enough to calculate it */
    sessionTotalTokens?: number | null;
    /** Installed OMC version (e.g. "4.1.10") */
    omcVersion: string | null;
    /** Latest available version from npm registry (null if up to date or unknown) */
    updateAvailable: string | null;
    /** Newer installed OMC version that has no built HUD, so this older HUD is rendering (null if none) */
    omcUnbuiltVersion?: string | null;
    /** Update channel the cached OMC update belongs to (null if unknown) */
    omcUpdateSource?: 'npm' | 'marketplace' | null;
    /** Installed Claude Code version reported by the statusline stdin payload */
    claudeCodeVersion?: string | null;
    /** Latest available Claude Code version (null if up to date or unknown) */
    claudeCodeUpdateAvailable?: string | null;
    /** Total tool_use blocks seen in transcript */
    toolCallCount: number;
    /** Total Task/proxy_Task calls seen in transcript */
    agentCallCount: number;
    /** Total Skill/proxy_Skill calls seen in transcript */
    skillCallCount: number;
    /** Last prompt submission time (from HUD state) */
    promptTime: Date | null;
    /** API key source: 'project', 'global', or 'env' */
    apiKeySource: ApiKeySource | null;
    /** True when an Anthropic API key is active (no OAuth subscription); used to surface a usage hint when built-in usage cannot be fetched */
    apiKeyMode?: boolean;
    /** OAuth subscription type (e.g. 'enterprise'), null when unavailable */
    subscriptionType?: string | null;
    /** OAuth rate limit tier (e.g. 'default_claude_zero'), null when unavailable */
    rateLimitTier?: string | null;
    /** Active profile name (derived from CLAUDE_CONFIG_DIR), null if default */
    profileName: string | null;
    /** Cached session summary state (generated by scripts/session-summary.mjs) */
    sessionSummary: SessionSummaryState | null;
    /** Name of the last tool called in this session */
    lastToolName?: string | null;
    /** Best-effort local transcript-backed request payload pressure estimate. */
    payloadEstimate?: PayloadEstimate | null;
    /** Jev judgment-point states and open breaker; null while no point runs. */
    jevState?: JevLiveState | null;
    /** Account pool view of an account session (OMC_ACCOUNTS_STATE_DIR set); null outside one, and null when the pool line is off. */
    accountPool?: AccountPoolView | null;
    /** True in an account session (OMC_ACCOUNTS_STATE_DIR set), whether or not the pool line is shown. */
    accountSession?: boolean;
    /** Cached attention queue; null while OMC_ATTENTION is not 1 or no cache exists. */
    attention?: AttentionCache | null;
}
export type HudPreset = 'minimal' | 'focused' | 'full' | 'opencode' | 'dense';
/**
 * Agent display format options:
 * - count: agents:2
 * - codes: agents:Oes (type-coded with model tier casing)
 * - codes-duration: agents:O(2m)es (codes with duration)
 * - detailed: agents:[architect(2m),explore,exec]
 * - descriptions: O:analyzing code | e:searching (codes + what they're doing)
 * - tasks: [analyzing code, searching...] (just descriptions - most readable)
 * - multiline: Multi-line display with full agent details on separate lines
 */
export type AgentsFormat = 'count' | 'codes' | 'codes-duration' | 'detailed' | 'descriptions' | 'tasks' | 'multiline';
/**
 * Thinking indicator format options:
 * - bubble: 💭 (thought bubble emoji)
 * - brain: 🧠 (brain emoji)
 * - face: 🤔 (thinking face emoji)
 * - text: "thinking" (full text)
 */
export type ThinkingFormat = 'bubble' | 'brain' | 'face' | 'text';
/**
 * CWD path format options:
 * - relative: ~/workspace/dotfiles (home-relative)
 * - absolute: /Users/dat/workspace/dotfiles (full path)
 * - folder: dotfiles (folder name only)
 */
export type CwdFormat = 'relative' | 'absolute' | 'folder';
/**
 * Model name format options:
 * - short: 'Opus', 'Sonnet', 'Haiku'
 * - versioned: 'Opus 4.8', 'Sonnet 4.5', 'Haiku 4.5'
 * - full: raw model ID like 'claude-opus-4-8-20260528'
 */
export type ModelFormat = 'short' | 'versioned' | 'full';
export type CallCountsFormat = 'auto' | 'emoji' | 'ascii';
export type HudLocale = 'en' | 'zh-CN';
export interface HudLabels {
    context: string;
    tokens: string;
    tool: string;
    agent: string;
    skill: string;
    ralph: string;
    background: string;
    thinking: string;
    model: string;
    staged: string;
    modified: string;
    untracked: string;
    ahead: string;
    behind: string;
}
export declare const DEFAULT_HUD_LABELS: HudLabels;
export declare const HUD_LOCALE_LABELS: Record<HudLocale, HudLabels>;
export declare const HUD_LABEL_KEYS: readonly (keyof HudLabels)[];
export declare function isHudLocale(value: unknown): value is HudLocale;
export declare function sanitizeHudLabels(labels: Partial<Record<keyof HudLabels, unknown>> | undefined): Partial<HudLabels>;
export declare function resolveHudLabels(locale?: unknown, labels?: Partial<Record<keyof HudLabels, unknown>>): HudLabels;
export interface HudElementConfig {
    cwd: boolean;
    cwdFormat: CwdFormat;
    useHyperlinks?: boolean;
    gitRepo: boolean;
    gitBranch: boolean;
    gitStatus: boolean;
    gitInfoPosition: 'above' | 'below';
    model: boolean;
    modelFormat: ModelFormat;
    modelBrackets?: boolean;
    effort: boolean;
    omcLabel: boolean;
    updateNotification?: boolean;
    rateLimits: boolean;
    ralph: boolean;
    autopilot: boolean;
    prdStory: boolean;
    activeSkills: boolean;
    lastSkill: boolean;
    contextBar: boolean;
    agents: boolean;
    agentsFormat: AgentsFormat;
    agentsMaxLines: number;
    backgroundTasks: boolean;
    todos: boolean;
    permissionStatus: boolean;
    thinking: boolean;
    thinkingFormat: ThinkingFormat;
    apiKeySource: boolean;
    account: boolean;
    hostname: boolean;
    profile: boolean;
    missionBoard?: boolean;
    metrics?: boolean;
    promptTime: boolean;
    sessionHealth: boolean;
    sessionDisplay?: 'duration' | 'id';
    showSessionDuration?: boolean;
    showHealthIndicator?: boolean;
    showTokens?: boolean;
    enterpriseMode?: boolean;
    showEnterpriseCost?: boolean;
    showCostForecast?: boolean;
    useBars: boolean;
    showCallCounts?: boolean;
    callCountsFormat?: CallCountsFormat;
    showLastTool?: boolean;
    sessionSummary: boolean;
    jev?: boolean;
    accountPool?: boolean;
    attention?: boolean;
    maxOutputLines: number;
    safeMode: boolean;
}
export interface HudThresholds {
    /** Context percentage that triggers warning color (default: 70) */
    contextWarning: number;
    /** Context percentage that triggers compact suggestion (default: 80) */
    contextCompactSuggestion: number;
    /** Context percentage that triggers critical color (default: 85) */
    contextCritical: number;
    /** Ralph iteration that triggers warning color (default: 7) */
    ralphWarning: number;
    /** Session cost forecast (USD) above which the cost forecast element is flagged. Unset: no ceiling; OMC_BUDGET_CEILING overrides it. */
    budgetWarning?: number;
}
export interface ContextLimitWarningConfig {
    /** Context percentage threshold that triggers the warning banner (default: 80) */
    threshold: number;
    /** Automatically queue /compact when threshold is exceeded (default: false) */
    autoCompact: boolean;
}
/**
 * Layout configuration for HUD element ordering.
 * Each group is an ordered array of element names.
 * Elements can be moved between groups (e.g., contextBar from main to line1).
 * Presets control on/off; layout controls order and placement.
 */
export interface LayoutConfig {
    /** Elements on the git/info line (above or below main, per gitInfoPosition) */
    line1?: string[];
    /** Elements on the main statusline */
    main?: string[];
    /** Elements rendered as separate detail lines below the main line */
    detail?: string[];
}
/**
 * Default element order matching the current hardcoded order in render.ts.
 * Used as fallback when no layout is configured.
 */
export declare const DEFAULT_ELEMENT_ORDER: Required<LayoutConfig>;
export interface HudConfig {
    preset: HudPreset;
    /** Optional HUD-label locale preset. Unsupported values are ignored. */
    locale?: HudLocale;
    /** Resolved HUD-only labels. Omitted configs fall back to DEFAULT_HUD_LABELS at render boundaries. */
    labels?: HudLabels;
    elements: HudElementConfig;
    thresholds: HudThresholds;
    staleTaskThresholdMinutes: number;
    contextLimitWarning: ContextLimitWarningConfig;
    /** Mission-board collection/rendering settings. */
    missionBoard?: MissionBoardConfig;
    /** Built-in usage API polling interval / success-cache TTL in milliseconds. */
    usageApiPollIntervalMs: number;
    /** Optional custom rate limit provider; omit to use built-in Anthropic/z.ai */
    rateLimitsProvider?: RateLimitsProviderConfig;
    /** Optional main HUD element ordering convenience setting. */
    elementOrder?: string[];
    /** Optional maximum width (columns) for statusline output. */
    maxWidth?: number;
    /** Controls maxWidth behavior: truncate with ellipsis (default) or wrap at " | " HUD element boundaries. */
    wrapMode?: 'truncate' | 'wrap';
    /** Optional element ordering. Overrides default order when set. Presets still control on/off. */
    layout?: LayoutConfig;
}
export declare const DEFAULT_HUD_USAGE_POLL_INTERVAL_MS: number;
export declare const DEFAULT_HUD_CONFIG: HudConfig;
export declare const PRESET_CONFIGS: Record<HudPreset, Partial<HudElementConfig>>;
