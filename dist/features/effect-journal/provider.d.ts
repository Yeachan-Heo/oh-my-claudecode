/**
 * Provider command of effect_commit (OMC_EFFECT_PROVIDER_CMD). Each call starts the command once, writes one JSON request
 * to its stdin and reads one JSON value from its stdout:
 *   {"op":"accept","effect_id","binding"}  -> {"decision","receipt_id","projection"}
 *   {"op":"query","effect_id","binding"}   -> the same shape, or {"decision":"unknown"}
 * The request never goes into argv, and stderr is not read, so nothing from the provider reaches the model.
 */
import type { EffectDecision } from './types.js';
export declare const PROVIDER_TIMEOUT_MS = 60000;
/** Time a provider tree gets between SIGTERM and SIGKILL after a timeout. */
export declare const KILL_GRACE_MS = 2000;
export type ProviderFailure = 'spawn_failed' | 'timeout' | 'exit_code' | 'invalid_output';
export type ProviderCall = {
    ok: true;
    value: unknown;
} | {
    ok: false;
    failure: ProviderFailure;
};
/** The provider's answer to accept or query, once its shape is checked. */
export interface ProviderDecision {
    decision: EffectDecision;
    receipt_id: string;
    projection: Record<string, unknown>;
}
/**
 * Run the provider command with one request. A missing answer, a non-zero exit, a timeout or output that is not JSON is
 * a failure; the caller decides what a failure means for the effect.
 */
export declare function callProvider(command: string, request: unknown, timeoutMs?: number): Promise<ProviderCall>;
/** What the provider declares about itself: its guarantees, and whether it can read back a decision. */
export interface ProviderDescription {
    guarantees: string[];
    readback: boolean;
}
/** Check the shape of a describe answer. */
export declare function readProviderDescription(value: unknown): ProviderDescription | undefined;
/** Check the shape of an accept or query answer. Anything else is not a decision. */
export declare function readProviderDecision(value: unknown): ProviderDecision | undefined;
