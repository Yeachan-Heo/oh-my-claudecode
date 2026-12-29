import { z } from 'zod';
/** Canonical scope spelling: lower case, no dots, so every platform resolves it to the same directory. */
export declare const EffectScopeSchema: z.ZodEffects<z.ZodString, string, string>;
export declare const EffectKeySchema: z.ZodEffects<z.ZodString, string, string>;
/**
 * Check a parsed JSON value iteratively: containers must stay within `maxDepth`, and numbers must be finite so a
 * stored receipt cannot be rewritten by JSON serialization (for example 1e400 parsed to Infinity becomes null).
 */
export declare function isBoundedJsonValue(root: unknown, maxDepth: number): boolean;
