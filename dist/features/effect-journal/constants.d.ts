import type { EffectState } from './types.js';
/** Lock wait for one record read-modify-write. */
export declare const EFFECT_LOCK_TIMEOUT_MS = 10000;
export declare const EFFECT_TRANSITIONS: Record<EffectState, readonly EffectState[]>;
export declare const EFFECT_SCOPE_PATTERN: RegExp;
export declare const EFFECT_RESERVED_SCOPE_PATTERN: RegExp;
