import type { EffectState } from './types.js';

/** Lock wait for one record read-modify-write. */
export const EFFECT_LOCK_TIMEOUT_MS = 10_000;

// Which states a record may move to. A terminal state has no entry: once reached, the record is never changed.
export const EFFECT_TRANSITIONS: Record<EffectState, readonly EffectState[]> = {
  intent: ['dispatched', 'outcome_unknown'],
  dispatched: ['accepted', 'rejected', 'no_change', 'outcome_unknown'],
  outcome_unknown: ['accepted', 'rejected', 'no_change'],
  accepted: [],
  rejected: [],
  no_change: [],
};

// Canonical and filesystem-stable: lower case, no dots (Windows strips a trailing dot), starting with a letter or digit.
// `Release` and `release` would otherwise share a directory on a case-insensitive filesystem and alias scopes.
export const EFFECT_SCOPE_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

// Win32 cannot use these as directory names, so a scope the API accepts must not resolve to one.
export const EFFECT_RESERVED_SCOPE_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;