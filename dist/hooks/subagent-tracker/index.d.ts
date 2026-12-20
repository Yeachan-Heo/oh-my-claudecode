/**
 * Subagent Tracker Hook Module
 *
 * Tracks SubagentStart and SubagentStop events for comprehensive agent monitoring.
 * Features:
 * - Track all spawned agents with parent mode context
 * - Detect stuck/stale agents (>5 min without progress)
 * - HUD integration for agent status display
 * - Automatic cleanup of orphaned agent state
 *
 * Storage: session-scoped under .omc/state/sessions/{sessionId}/subagent-tracking-state.json
 * Locking:  withFileLockSync from file-lock.ts (O_CREAT|O_EXCL advisory lock)
 */
import { type WorktreeDirtyEvidence } from './worktree-evidence.js';
import { resolveSubagentReport } from './report-source.js';
import { type HostBackgroundTask, type OwnedTask } from './owned-jobs.js';
import { type TreeBinding } from '../../lib/tree-binding.js';
export { resolveSubagentReport };
export interface SubagentInfo {
    agent_id: string;
    agent_type: string;
    started_at: string;
    parent_mode: string;
    task_description?: string;
    /** Explicit user-chosen name (Agent tool `name`) — authoritative address. */
    name?: string;
    /** User-supplied description (Agent tool `description`) — display/address fallback (#3665). */
    description?: string;
    file_ownership?: string[];
    status: "running" | "completed" | "failed";
    completed_at?: string;
    duration_ms?: number;
    output_summary?: string;
    tool_usage?: ToolUsageEntry[];
    token_usage?: TokenUsage;
    /** Set on stop when the transcript total is above OMC_SUBAGENT_TOKEN_LIMIT. */
    token_limit_exceeded?: boolean;
    model?: string;
    synthetic?: boolean;
    telemetry_status?: "unmatched_stop";
    telemetry_note?: string;
    /** Bounded dirty-worktree evidence recorded on abnormal termination (#3663). */
    worktree_evidence?: WorktreeDirtyEvidence;
    /** Completion-gate reminders already sent for this agent (OMC_SUBAGENT_STOP_GATE=1). */
    stop_gate_attempts?: number;
    /** Tree binding at the start of a reviewer agent (code-reviewer, architect, critic); the stop compares it. */
    startBinding?: TreeBinding;
}
export interface ToolUsageEntry {
    tool_name: string;
    timestamp: string;
    duration_ms?: number;
    success?: boolean;
}
export interface ToolTimingStats {
    count: number;
    avg_ms: number;
    max_ms: number;
    total_ms: number;
    failures: number;
}
export interface AgentPerformance {
    agent_id: string;
    tool_timings: Record<string, ToolTimingStats>;
    token_usage: TokenUsage;
    bottleneck?: string;
    parallel_efficiency?: number;
}
export interface TokenUsage {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    /** Written by the transcript total; absent on records from older state. */
    cache_creation_tokens?: number;
    cost_usd: number;
    /** The total is a lower bound: a budget, size cap or missing usage cut the transcript read short. */
    partial?: boolean;
    partial_reason?: "deadline" | "size-cap" | "no-usage-records";
}
export interface SubagentTrackingState {
    agents: SubagentInfo[];
    total_spawned: number;
    total_completed: number;
    total_failed: number;
    last_updated: string;
}
export interface SubagentStartInput {
    session_id: string;
    transcript_path: string;
    cwd: string;
    permission_mode: string;
    hook_event_name: "SubagentStart";
    agent_id: string;
    agent_type: string;
    /** Explicit user-chosen name (Agent tool `name`) — authoritative address. */
    name?: string;
    /** User-supplied description (Agent tool `description`) — display/address fallback (#3665). */
    description?: string;
    prompt?: string;
    model?: string;
}
export interface SubagentStopInput {
    session_id: string;
    transcript_path: string;
    cwd: string;
    permission_mode: string;
    hook_event_name: "SubagentStop";
    agent_id?: string;
    agent_type?: string;
    output?: string;
    /** @deprecated The SDK does not provide a success field. Use inferred status instead. */
    success?: boolean;
    /** True when this Stop follows a block of a Stop hook of the same agent. */
    stop_hook_active?: boolean;
    last_assistant_message?: string;
    /** Transcript of the stopped subagent; its assistant rows carry the token usage. */
    agent_transcript_path?: string;
    /** Background jobs the host lists as running (OMC_BG_JOBS_GATE=1 reads them). */
    background_tasks?: HostBackgroundTask[];
}
export interface SubagentStopOptions {
    /** Clock in ms (test seam). Defaults to Date.now. */
    now?: () => number;
    /** Jobs the stopping agent started, as the PreToolUse hook recorded them (OMC_BG_JOBS_GATE=1); the host confirms them. */
    ownedTasks?: readonly OwnedTask[];
    /** The agent declared a structured result (OMC_AGENT_YIELD=1) that agent_yield has not submitted; read by the completion gate. */
    yieldPending?: boolean;
}
export interface HookOutput {
    continue: boolean;
    /** 'block' sends `reason` back to the agent, which then keeps working (SubagentStop). */
    decision?: "block";
    reason?: string;
    hookSpecificOutput?: {
        hookEventName: string;
        additionalContext?: string;
        agent_count?: number;
        stale_agents?: string[];
    };
    suppressOutput?: boolean;
    systemMessage?: string;
}
export interface AgentIntervention {
    type: "timeout" | "deadlock" | "excessive_cost" | "file_conflict";
    agent_id: string;
    agent_type: string;
    reason: string;
    suggested_action: "kill" | "restart" | "warn" | "skip";
    auto_execute: boolean;
}
export declare const COST_LIMIT_USD = 1;
export declare const DEADLOCK_CHECK_THRESHOLD = 3;
/**
 * Merge two tracker states with deterministic semantics.
 * Used by debounced flush to combine disk state with in-memory pending state.
 *
 * Merge rules:
 * - Counters (total_spawned, total_completed, total_failed): Math.max
 * - Agents: union by agent_id; if same ID exists in both, newer timestamp wins
 * - last_updated: Math.max of both timestamps
 */
export declare function mergeTrackerStates(diskState: SubagentTrackingState, pendingState: SubagentTrackingState): SubagentTrackingState;
/**
 * Get the state file path for a given directory and optional session ID.
 * Creates the parent directory if it does not exist.
 *
 * @deprecated Use resolveWritePath / resolveReadPath for new code.
 */
export declare function getStateFilePath(directory: string, sessionId?: string): string;
/**
 * Read tracking state directly from disk, bypassing the pending writes cache.
 * Used during flush to get the latest on-disk state for merging.
 *
 * When sessionId is provided, reads the session-scoped file (or legacy fallback).
 * When sessionId is absent, reads the legacy file. If the legacy file doesn't exist
 * but session-scoped files do exist under this directory, merges them all — this
 * preserves backward-compat for callers that read without a session ID after state
 * was written exclusively to session-scoped paths.
 */
export declare function readDiskState(directory: string, sessionId?: string): SubagentTrackingState;
/**
 * Read tracking state from file.
 * If there's a pending write for this directory/session, returns it instead of reading disk.
 *
 * When sessionId is provided, looks for a pending write keyed by the exact session-scoped
 * write path (precise, no cross-session contamination).
 *
 * When sessionId is absent, returns the pending write for the legacy path if present,
 * then falls back to checking if any pending write belongs to this directory (any session)
 * — this preserves backward-compat for callers that wrote with a session ID (e.g. via a
 * hook) and then read back without one immediately afterward.
 */
export declare function readTrackingState(directory: string, sessionId?: string): SubagentTrackingState;
/**
 * Execute the flush: lock -> re-read disk -> merge -> write -> unlock.
 * Uses withFileLockSync from file-lock.ts for proper O_CREAT|O_EXCL locking.
 * Returns true on success, false if lock could not be acquired.
 */
export declare function executeFlush(directory: string, pendingState: SubagentTrackingState, sessionId?: string): boolean;
/**
 * Write tracking state with debouncing to reduce I/O.
 * The flush callback acquires the lock, re-reads disk state, merges with
 * the pending in-memory delta, and writes atomically.
 * If the lock cannot be acquired, retries with exponential backoff (max 3 retries).
 *
 * Keyed by write path (session-scoped when sessionId is present) so different
 * sessions never share a debounce slot.
 */
export declare function writeTrackingState(directory: string, state: SubagentTrackingState, sessionId?: string): void;
/**
 * Flush any pending debounced writes immediately using the merge-aware path.
 * Call this in tests before cleanup to ensure state is persisted.
 */
export declare function flushPendingWrites(): void;
/**
 * Get list of stale agents (running for too long)
 */
export declare function getStaleAgents(state: SubagentTrackingState): SubagentInfo[];
/**
 * Process SubagentStart event
 */
export declare function processSubagentStart(input: SubagentStartInput): HookOutput;
/**
 * Process SubagentStop event
 */
export declare function processSubagentStop(input: SubagentStopInput, options?: SubagentStopOptions): HookOutput;
/**
 * Cleanup stale agents (mark as failed)
 */
export declare function cleanupStaleAgents(directory: string, sessionId?: string): number;
/**
 * Get count of active (running) agents
 */
export interface ActiveAgentSnapshot {
    count: number;
    lastUpdatedAt?: string;
}
export declare function getActiveAgentSnapshot(directory: string, sessionId?: string): ActiveAgentSnapshot;
export declare function getActiveAgentCount(directory: string, sessionId?: string): number;
/**
 * Get agents by type
 */
export declare function getAgentsByType(directory: string, agentType: string, sessionId?: string): SubagentInfo[];
/**
 * Get all running agents
 */
export declare function getRunningAgents(directory: string, sessionId?: string): SubagentInfo[];
/**
 * Get tracking stats
 */
export declare function getTrackingStats(directory: string, sessionId?: string): {
    running: number;
    completed: number;
    failed: number;
    total: number;
};
/**
 * Record a tool usage event for a specific agent
 * Called from PreToolUse/PostToolUse hooks to track which agent uses which tool
 */
export declare function recordToolUsage(directory: string, agentId: string, toolName: string, success?: boolean, sessionId?: string): void;
/**
 * Record tool usage with timing data
 * Called from PostToolUse hook with duration information
 */
export declare function recordToolUsageWithTiming(directory: string, agentId: string, toolName: string, durationMs: number, success: boolean, sessionId?: string): void;
/**
 * Generate a formatted dashboard of all running agents
 * Used for debugging parallel agent execution in ultrawork mode
 */
export declare function getAgentDashboard(directory: string, sessionId?: string): string;
/**
 * Generate a rich observatory view of all running agents
 * Includes: performance metrics, token usage, file ownership, bottlenecks
 * For HUD integration and debugging parallel agent execution
 */
export declare function getAgentObservatory(directory: string, sessionId?: string): {
    header: string;
    lines: string[];
    summary: {
        total_agents: number;
        total_cost_usd: number;
        efficiency: number;
        interventions: number;
    };
};
/**
 * Suggest interventions for problematic agents
 * Checks for: stale agents, cost limit exceeded, file conflicts
 */
export declare function suggestInterventions(directory: string, sessionId?: string): AgentIntervention[];
/**
 * Calculate parallel efficiency score (0-100)
 * 100 = all agents actively running, 0 = all stale/waiting
 */
export declare function calculateParallelEfficiency(directory: string, sessionId?: string): {
    score: number;
    active: number;
    stale: number;
    total: number;
};
/**
 * Record file ownership when an agent modifies a file
 * Called from PreToolUse hook when Edit/Write tools are used
 */
export declare function recordFileOwnership(directory: string, agentId: string, filePath: string, sessionId?: string): void;
/**
 * Check for file conflicts between running agents
 * Returns files being modified by more than one agent
 */
export declare function detectFileConflicts(directory: string, sessionId?: string): Array<{
    file: string;
    agents: string[];
}>;
/**
 * Get all file ownership for running agents
 */
export declare function getFileOwnershipMap(directory: string, sessionId?: string): Map<string, string>;
/**
 * Get performance metrics for a specific agent
 */
export declare function getAgentPerformance(directory: string, agentId: string, sessionId?: string): AgentPerformance | null;
/**
 * Get performance for all running agents
 */
export declare function getAllAgentPerformance(directory: string, sessionId?: string): AgentPerformance[];
/**
 * Update token usage for an agent (called from SubagentStop)
 */
export declare function updateTokenUsage(directory: string, agentId: string, tokens: Partial<TokenUsage>, sessionId?: string): void;
/**
 * Handle SubagentStart hook
 */
export declare function handleSubagentStart(input: SubagentStartInput): Promise<HookOutput>;
/**
 * Handle SubagentStop hook
 */
export declare function handleSubagentStop(input: SubagentStopInput, options?: SubagentStopOptions): Promise<HookOutput>;
/**
 * Clear all tracking state (for testing or cleanup)
 */
export declare function clearTrackingState(directory: string, sessionId?: string): void;
