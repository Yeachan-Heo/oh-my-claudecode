/**
 * Session Replay Module
 *
 * Records agent lifecycle events as JSONL for timeline visualization
 * and post-session bottleneck analysis.
 *
 * Events are appended to: .omc/state/agent-replay-{sessionId}.jsonl
 */
export type ReplayEventType = 'agent_start' | 'agent_stop' | 'tool_start' | 'tool_end' | 'file_touch' | 'intervention' | 'error' | 'hook_fire' | 'hook_result' | 'keyword_detected' | 'skill_activated' | 'skill_invoked' | 'mode_change' | 'tool_error';
export interface ReplayEvent {
    /** Seconds since session start */
    t: number;
    /** Session epoch in ms; written on the first event of a replay file only */
    epoch_ms?: number;
    /** Agent ID (short) */
    agent: string;
    /** Agent type (without prefix) */
    agent_type?: string;
    /** Event type */
    event: ReplayEventType;
    /** Event-specific data */
    tool?: string;
    file?: string;
    duration_ms?: number;
    task?: string;
    success?: boolean;
    reason?: string;
    synthetic?: boolean;
    telemetry_status?: "unmatched_stop";
    parent_mode?: string;
    model?: string;
    /** Agent-tool description (unnamed-agent address fallback, #3665). */
    description?: string;
    /** Agent-tool explicit name (authoritative address). */
    name?: string;
    /** Bounded dirty-worktree evidence recorded on abnormal termination (#3663). */
    dirty_worktree?: {
        tracked: number;
        untracked: number;
        ignored: number;
        worktree_root: string;
        truncated: boolean;
    };
    /** Token usage of a stopped agent, from its transcript. */
    tokens?: ReplayTokens;
    /** Set when the token total is above OMC_SUBAGENT_TOKEN_LIMIT. */
    token_limit_exceeded?: boolean;
    /** Hook name (e.g., "keyword-detector") */
    hook?: string;
    /** Claude Code event (e.g., "UserPromptSubmit") */
    hook_event?: string;
    /** Detected keyword */
    keyword?: string;
    /** Activated skill name */
    skill_name?: string;
    /** Skill source */
    skill_source?: string;
    /** Previous mode */
    mode_from?: string;
    /** New mode */
    mode_to?: string;
    /** Whether context was injected */
    context_injected?: boolean;
    /** Injected context size (bytes) */
    context_length?: number;
    /** Class of a failed tool call (tool_error events, scripts/lib/tool-error-class.mjs) */
    error_class?: string;
    /** Subclass of a Bash or PowerShell error from shell-checks (tool_error events) */
    shell_class?: string;
    /** Masked, one-line excerpt of the error text (tool_error events) */
    error_excerpt?: string;
}
export interface AgentBreakdown {
    type: string;
    count: number;
    total_ms: number;
    avg_ms: number;
    models: string[];
}
export interface ReplaySummary {
    session_id: string;
    duration_seconds: number;
    total_events: number;
    agents_spawned: number;
    agents_completed: number;
    agents_failed: number;
    agents_untracked_stops?: number;
    /** Number of agent stops that left a dirty worktree behind (#3663). */
    dirty_worktrees?: number;
    /** Token total of each agent stop that has a transcript total. */
    agent_tokens?: Array<{
        agent: string;
        agent_type: string;
        total_tokens: number;
        partial?: boolean;
        token_limit_exceeded?: boolean;
    }>;
    tool_summary: Record<string, {
        count: number;
        total_ms: number;
        avg_ms: number;
        max_ms: number;
    }>;
    bottlenecks: Array<{
        tool: string;
        agent: string;
        avg_ms: number;
    }>;
    timeline_range: {
        start: number;
        end: number;
    };
    files_touched: string[];
    hooks_fired?: number;
    keywords_detected?: string[];
    skills_activated?: string[];
    skills_invoked?: string[];
    mode_transitions?: Array<{
        from: string;
        to: string;
        at: number;
    }>;
    agent_breakdown?: AgentBreakdown[];
    cycle_count?: number;
    cycle_pattern?: string;
    /** Failed tool calls of the session (tool_error events), counted per class and per tool. */
    tool_errors?: {
        total: number;
        by_class: Record<string, number>;
        by_tool: Record<string, number>;
    };
}
/**
 * Name of a session's replay log. The id is sanitized to prevent path traversal.
 */
export declare function replayFileName(sessionId: string): string;
/**
 * Get the replay file path for a session
 */
export declare function getReplayFilePath(directory: string, sessionId: string): string;
/**
 * Append a replay event to the JSONL file
 */
export declare function appendReplayEvent(directory: string, sessionId: string, event: Omit<ReplayEvent, 't'>): void;
/**
 * Record agent start event
 */
export declare function recordAgentStart(directory: string, sessionId: string, agentId: string, agentType: string, task?: string, parentMode?: string, model?: string, description?: string, name?: string): void;
export interface ReplayTokens {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_creation_tokens: number;
    /** Sum of the four buckets. */
    total_tokens: number;
    /** The total is a lower bound. */
    partial?: boolean;
}
export interface AgentStopReplayMetadata {
    synthetic?: boolean;
    telemetry_status?: "unmatched_stop";
    reason?: string;
    /** Bounded dirty-worktree evidence (issue #3663). */
    dirty_worktree?: {
        tracked: number;
        untracked: number;
        ignored: number;
        worktree_root: string;
        truncated: boolean;
    };
    tokens?: ReplayTokens;
    token_limit_exceeded?: boolean;
}
/**
 * Record agent stop event
 */
export declare function recordAgentStop(directory: string, sessionId: string, agentId: string, agentType: string, success: boolean, durationMs?: number, metadata?: AgentStopReplayMetadata): void;
/**
 * Record tool execution event
 */
export declare function recordToolEvent(directory: string, sessionId: string, agentId: string, toolName: string, eventType: 'tool_start' | 'tool_end', durationMs?: number, success?: boolean): void;
/**
 * Record file touch event
 */
export declare function recordFileTouch(directory: string, sessionId: string, agentId: string, filePath: string): void;
/**
 * Record intervention event
 */
export declare function recordIntervention(directory: string, sessionId: string, agentId: string, reason: string): void;
/**
 * Read all events from a replay file
 */
export declare function readReplayEvents(directory: string, sessionId: string): ReplayEvent[];
/**
 * Detect repeating cycles in an agent type sequence.
 * E.g., [planner, critic, planner, critic] → 2 cycles of "planner/critic"
 * Tries pattern lengths from 2 up to half the sequence length.
 * Opt-in OMC_REPLAY_CYCLE_RECENT_200=1: search only the last 200 entries and try every start
 * offset. Every offset costs O(n^3) in total, so the window keeps a long session from stalling the hook.
 * Default: only patterns that start at the first entry, over the whole sequence (as on dev).
 */
export declare function detectCycles(fullSequence: string[]): {
    cycles: number;
    pattern: string;
};
/**
 * Generate a summary of a replay session for bottleneck analysis
 */
export declare function getReplaySummary(directory: string, sessionId: string): ReplaySummary;
/**
 * Reset session start time cache (for testing)
 */
export declare function resetSessionStartTimes(): void;
