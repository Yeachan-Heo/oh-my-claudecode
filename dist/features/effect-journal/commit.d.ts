/**
 * effect_commit: a protected effect is performed by the provider, never by the model's own tool call.
 *
 * The journal record is written before the provider is called. A key that was already dispatched, or whose outcome is
 * unknown, is only ever queried: the provider is never asked to accept the same key twice. A record left in intent was
 * never sent (the creator marks it dispatched before it calls the provider), so the first retry claims it and sends the
 * accept; the claim is one locked transition, so two racing retries send one accept. A claim that did not move the record
 * is never allowed to send accept, and a recovered intent is requalified against the current rules and provider. A lost
 * answer leaves the record as outcome_unknown; a retry only queries it, and only the provider's answer settles it. While
 * one caller holds the accept fence of a record, no other caller queries it, so an accept still in flight is never moved
 * to outcome_unknown.
 */
import { type EffectRule } from '../../../scripts/lib/effect-accept.mjs';
import type { EffectDecision } from './types.js';
export type EffectErrorCode = 'invalid_input' | 'provider_not_configured' | 'provider_not_qualified' | 'binding_conflict' | 'outcome_unknown';
export interface EffectCommitInput {
    effect_kind: string;
    effect_id: string;
    args: Record<string, unknown>;
}
export interface EffectCommitOptions {
    stateDir: string;
    providerCommand: string | undefined;
    sessionId: string | undefined;
    rules: EffectRule[];
    timeoutMs?: number;
}
export type EffectCommitOutcome = {
    ok: true;
    decision: EffectDecision;
    receipt_id: string | null;
    projection: Record<string, unknown> | null;
    replayed: boolean;
} | {
    ok: false;
    error: EffectErrorCode;
    message: string;
};
export declare function effectCommit(input: EffectCommitInput, options: EffectCommitOptions): Promise<EffectCommitOutcome>;
/** Canonical JSON: object keys sorted at every level, so one set of arguments has one binding digest. */
export declare function canonicalJson(value: unknown): string;
