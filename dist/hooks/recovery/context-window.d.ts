/**
 * Context Window Limit Recovery
 *
 * Detects context window limit errors and injects recovery messages
 * to help Claude recover gracefully.
 */
import type { ParsedTokenLimitError, RecoveryResult, RecoveryConfig } from './types.js';
/**
 * Remove session state for a given session ID (call on context window exhaustion).
 */
export declare function clearSessionState(sessionId: string): void;
/**
 * Parse an error to detect if it's a token limit error
 * @deprecated no replacement; removal in the next major
 */
export declare function parseTokenLimitError(err: unknown): ParsedTokenLimitError | null;
/**
 * Check if text contains a context limit error
 * @deprecated no replacement; removal in the next major
 */
export declare function containsTokenLimitError(text: string): boolean;
/**
 * Handle context window limit recovery
 * @deprecated no replacement; removal in the next major
 */
export declare function handleContextWindowRecovery(sessionId: string, error: unknown, config?: RecoveryConfig): RecoveryResult;
/**
 * Check if text contains a context limit error
 * @deprecated no replacement; removal in the next major
 */
export declare function detectContextLimitError(text: string): boolean;
