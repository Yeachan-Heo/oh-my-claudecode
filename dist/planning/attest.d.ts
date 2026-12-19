/**
 * Plan attestation: the registry records the SHA-256 of the plan version a user approved.
 * A hash is a local record, not a signature or a human consent.
 * Idea from planning-with-files docs/attestation-locking.md (MIT); implementation is our own.
 *
 * `full` attests the exact text. `checkbox-only` attests a text whose only change since the
 * previous attested version is checkbox state ("- [ ]" to "- [x]"); the normalized hash keeps
 * the text without checkbox state, so any tick state of the same plan matches.
 */
export type PlanAttestationMode = 'full' | 'checkbox-only';
export interface PlanAttestationEntry {
    mode: PlanAttestationMode;
    sha256: string;
    normalizedSha256: string;
    attestedAt: string;
}
export interface AttestPlanOptions {
    checkboxOnly?: boolean;
    root?: string;
}
export declare function sha256Hex(text: string): string;
export declare function normalizePlanCheckboxes(content: string): string;
/**
 * Record the current text of a plan file as its attested version.
 * With `checkboxOnly`, the file must already have an attested version and differ from it only in checkbox state.
 */
export declare function attestPlan(planFile: string, options?: AttestPlanOptions): PlanAttestationEntry;
