/**
 * Thinking Block Validator Constants
 *
 * Constants for validation patterns, messages, and model detection.
 *
 * Ported from oh-my-opencode's thinking-block-validator hook.
 */

/**
 * Hook name identifier
 * @deprecated no replacement; removal in the next major
 */
export const HOOK_NAME = "thinking-block-validator";

/**
 * Part types that are considered "content" (non-thinking)
 * @deprecated no replacement; removal in the next major
 */
export const CONTENT_PART_TYPES = [
  "tool",
  "tool_use",
  "text"
] as const;

/**
 * Part types that are considered "thinking"
 * @deprecated no replacement; removal in the next major
 */
export const THINKING_PART_TYPES = [
  "thinking",
  "reasoning",
  "redacted_thinking"
] as const;

/**
 * Model patterns that support extended thinking
 * Aligns with think-mode/switcher.ts patterns
 * @deprecated no replacement; removal in the next major
 */
export const THINKING_MODEL_PATTERNS = [
  "thinking",
  "-high",
  "claude-sonnet-4",
  "claude-opus-4",
  "claude-3"
] as const;

/**
 * Default thinking content for synthetic blocks
 * @deprecated no replacement; removal in the next major
 */
export const DEFAULT_THINKING_CONTENT = "[Continuing from previous reasoning]";

/**
 * Prefix for synthetic thinking part IDs
 * @deprecated no replacement; removal in the next major
 */
export const SYNTHETIC_THINKING_ID_PREFIX = "prt_0000000000_synthetic_thinking";

/**
 * Error message that this hook prevents
 * @deprecated no replacement; removal in the next major
 */
export const PREVENTED_ERROR = "Expected thinking/redacted_thinking but found tool_use";
