import { type VerificationReceipt, type VerificationReceiptReason } from './receipt.js';
/** Caller-owned required coverage. Never sourced from the untrusted receipt. */
export interface TrustedVerificationRequirements {
    /** Exact, nonblank command strings: at least one, no duplicates. */
    readonly requiredCommands: readonly string[];
    /** Exact live-evidence commands; when present, nonempty and unique. */
    readonly liveCommands?: readonly string[];
}
export type VerificationAssessmentReason = VerificationReceiptReason | 'invalid-policy' | 'missing-required-checks' | 'missing-live-checks' | 'live-verdict-required';
export type VerificationAssessment = {
    readonly accepted: true;
    readonly receipt: VerificationReceipt;
} | {
    readonly accepted: false;
    readonly reason: VerificationAssessmentReason;
    /** Trusted commands without an exact declared check; empty otherwise. */
    readonly missingCommands: readonly string[];
};
/**
 * Assess declared receipt checks against an explicit trusted policy.
 *
 * Receipt and context failures from the existing receipt helpers take
 * precedence, so a stale or mismatched receipt never reaches policy coverage.
 * Every receipt check is already schema-bound to `executed: true` and
 * `exitCode: 0`, so an exact command match is a successful declared check.
 */
export declare function assessVerificationReceipt(value: unknown, currentContext: unknown, trustedRequirements: unknown): VerificationAssessment;
