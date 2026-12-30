/**
 * Refusal of values that carry the masking marker, so a masked secret cannot be written back into a file.
 * Ported from openclaw extensions/oc-path/src/oc-path/sentinel.ts (MIT License).
 * The marker is the one the secret mask writes (scripts/lib/jev-state-mask.mjs, MASKED_VALUE).
 */
export declare const REDACTED_SENTINEL = "***";
export declare class OcEmitSentinelError extends Error {
    constructor(path: string);
}
export declare function guardSentinel(value: unknown, ocPath: string | (() => string)): void;
