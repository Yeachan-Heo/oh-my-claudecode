/**
 * Preemptive Compaction Hook
 *
 * Monitors context usage and warns before hitting the context limit.
 * Encourages proactive compaction to prevent context overflow.
 *
 * Adapted from oh-my-opencode's preemptive-compaction hook.
 *
 * Note: This is a simplified version for Claude Code's shell hook system.
 * The original uses OpenCode's plugin event system for automatic summarization.
 * This version injects warning messages to prompt manual compaction.
 */
import type { ContextUsageResult, PreemptiveCompactionConfig } from './types.js';
/**
 * Rapid-fire debounce window (ms).
 * When multiple tool outputs arrive within this window (e.g. simultaneous
 * subagent completions in swarm/ultrawork), only the first triggers
 * context analysis. Subsequent calls within the window are skipped.
 * This is much shorter than COMPACTION_COOLDOWN_MS (which debounces warnings)
 * and specifically targets the concurrent flood scenario (issue #453).
 * @deprecated no replacement; removal in the next major
 */
declare const RAPID_FIRE_DEBOUNCE_MS = 500;
/**
 * Estimate tokens from text content
 * @deprecated no replacement; removal in the next major
 */
export declare function estimateTokens(text: string): number;
/**
 * Analyze context usage based on conversation content
 * @deprecated no replacement; removal in the next major
 */
export declare function analyzeContextUsage(content: string, config?: PreemptiveCompactionConfig): ContextUsageResult;
/**
 * Create preemptive compaction hook
 *
 * This hook monitors context usage and injects warning messages
 * when approaching the context limit.
 * @deprecated no replacement; removal in the next major
 */
export declare function createPreemptiveCompactionHook(config?: PreemptiveCompactionConfig): {
    postToolUse: () => null;
    stop: () => null;
} | {
    /**
     * PostToolUse - Check context usage after large tool outputs
     * Returns Promise<string | null> to support active mode Jev resolution
     */
    postToolUse: (input: {
        tool_name: string;
        session_id: string;
        tool_input: Record<string, unknown>;
        tool_response?: string;
    }) => Promise<string | null>;
    /**
     * Stop event - Check context before stopping
     */
    stop: (input: {
        session_id: string;
    }) => string | null;
};
/**
 * Get estimated token usage for a session
 * @deprecated no replacement; removal in the next major
 */
export declare function getSessionTokenEstimate(sessionId: string): number;
/**
 * Reset token estimate for a session (e.g., after compaction)
 * @deprecated no replacement; removal in the next major
 */
export declare function resetSessionTokenEstimate(sessionId: string): void;
/**
 * Clear the rapid-fire debounce state for a session (for testing).
 * @deprecated no replacement; removal in the next major
 */
export declare function clearRapidFireDebounce(sessionId: string): void;
export type { ContextUsageResult, PreemptiveCompactionConfig, } from './types.js';
export { RAPID_FIRE_DEBOUNCE_MS };
export { DEFAULT_THRESHOLD, CRITICAL_THRESHOLD, COMPACTION_COOLDOWN_MS, MAX_WARNINGS, CLAUDE_DEFAULT_CONTEXT_LIMIT, CHARS_PER_TOKEN, CONTEXT_WARNING_MESSAGE, CONTEXT_CRITICAL_MESSAGE, } from './constants.js';
