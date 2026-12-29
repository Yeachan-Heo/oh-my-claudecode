import { z } from 'zod';
import { EFFECT_RESERVED_SCOPE_PATTERN, EFFECT_SCOPE_PATTERN } from './constants.js';
/**
 * A lone UTF-16 surrogate cannot be encoded as UTF-8: Buffer.from replaces it with U+FFFD, so two distinct keys would
 * hash to one record path and alias one effect to another. Refuse it before hashing.
 */
function hasLoneSurrogate(text) {
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code >= 0xdc00 && code <= 0xdfff)
            return true;
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = text.charCodeAt(i + 1);
            if (!(next >= 0xdc00 && next <= 0xdfff))
                return true;
            i += 1;
        }
    }
    return false;
}
/** Canonical scope spelling: lower case, no dots, so every platform resolves it to the same directory. */
export const EffectScopeSchema = z
    .string()
    .regex(EFFECT_SCOPE_PATTERN, 'invalid effect scope')
    .refine((scope) => !EFFECT_RESERVED_SCOPE_PATTERN.test(scope), 'invalid effect scope');
export const EffectKeySchema = z
    .string()
    .refine((key) => !hasLoneSurrogate(key), 'invalid effect key: unpaired UTF-16 surrogate');
/**
 * Check a parsed JSON value iteratively: containers must stay within `maxDepth`, and numbers must be finite so a
 * stored receipt cannot be rewritten by JSON serialization (for example 1e400 parsed to Infinity becomes null).
 */
export function isBoundedJsonValue(root, maxDepth) {
    const stack = [{ value: root, depth: 0 }];
    while (stack.length > 0) {
        const { value, depth } = stack.pop();
        if (depth > maxDepth)
            return false;
        if (typeof value === 'number' && !Number.isFinite(value))
            return false;
        if (Array.isArray(value)) {
            for (const item of value)
                stack.push({ value: item, depth: depth + 1 });
        }
        else if (value !== null && typeof value === 'object') {
            for (const item of Object.values(value))
                stack.push({ value: item, depth: depth + 1 });
        }
    }
    return true;
}
