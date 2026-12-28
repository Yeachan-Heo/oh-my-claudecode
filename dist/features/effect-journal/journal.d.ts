/**
 * Effect journal: one record per protected effect key, written under a lock before the provider is called.
 *
 * A record holds hashes and the provider's receipt only. Argument payloads are never written. Once a record is terminal
 * (accepted, rejected or no_change) it is not changed again, so a replay returns the stored decision.
 *
 * Contract source: docs/architecture/rfcs/provider-effect-acceptance-v0.md in the loopx project (Apache-2.0). The
 * journal keeps the provider's decision as its own fact and never decides for the provider.
 */
import type { BeginResult, EffectReceipt, EffectRecord, EffectState, TransitionResult } from './types.js';
export declare function sha256Hex(text: string): string;
export declare function isTerminalState(state: EffectState): boolean;
/** Path of the record of one key in one scope: state/effects/<scope>/<sha256(key)>.json. */
export declare function effectRecordPath(stateDir: string, scope: string, key: string): string;
export declare function readEffectRecord(stateDir: string, scope: string, key: string): EffectRecord | undefined;
/** Every record of one key, across scopes. Used by the owner command, which gets the key without the scope. */
export declare function findEffectRecordsByKey(stateDir: string, key: string): EffectRecord[];
/**
 * Create the intent record for a key, or return the record that already holds it. The same key with another binding
 * is reported as binding_conflict and nothing is written.
 */
export declare function beginEffect(input: {
    stateDir: string;
    scope: string;
    key: string;
    bindingSha256: string;
}): BeginResult;
/**
 * Move a record to a new state under the lock. A terminal record is never changed. When bindingSha256 is given, a record
 * with another binding is left alone and reported as binding_conflict. The owner command omits the binding.
 * A move follows EFFECT_TRANSITIONS; `intent` is set only by beginEffect. A terminal state needs a receipt whose decision is that
 * state, and a non-terminal state takes no receipt.
 */
export declare function transitionEffect(input: {
    stateDir: string;
    scope: string;
    key: string;
    bindingSha256?: string;
    to: EffectState;
    receipt?: EffectReceipt;
}): TransitionResult;
