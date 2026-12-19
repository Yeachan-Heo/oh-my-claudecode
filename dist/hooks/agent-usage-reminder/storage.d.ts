/**
 * Agent Usage Reminder Storage
 *
 * Persists agent usage state across sessions.
 *
 * Ported from oh-my-opencode's agent-usage-reminder hook.
 */
import type { AgentUsageState } from './types.js';
/** @deprecated no replacement; removal in the next major */
export declare function loadAgentUsageState(sessionID: string): AgentUsageState | null;
/** @deprecated no replacement; removal in the next major */
export declare function saveAgentUsageState(state: AgentUsageState): void;
/** @deprecated no replacement; removal in the next major */
export declare function clearAgentUsageState(sessionID: string): void;
