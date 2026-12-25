/**
 * Directive Detector
 * Detects and extracts user directives from messages and tool outputs
 */
import { UserDirective } from './types.js';
/**
 * Patterns that indicate user directives
 */
export declare const DIRECTIVE_PATTERNS: RegExp[];
/**
 * Detect directives from user message
 */
export declare function detectDirectivesFromMessage(message: string): UserDirective[];
/**
 * Infer directives from repeated patterns
 *
 * @deprecated No production caller in this repository. No replacement; removal in the next major.
 */
export declare function inferDirectiveFromPattern(commandHistory: string[], threshold?: number): UserDirective | null;
/**
 * Add directive if not duplicate
 *
 * Expired directives are dropped first, so they neither block a duplicate nor count toward the limit.
 */
export declare function addDirective(directives: UserDirective[] | null | undefined, newDirective: UserDirective, now?: number): UserDirective[];
/**
 * Format directives for context injection
 */
export declare function formatDirectivesForContext(directives: UserDirective[], now?: number): string;
