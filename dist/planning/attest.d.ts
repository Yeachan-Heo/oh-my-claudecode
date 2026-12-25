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
export type PlanAttestationStatus = 'none' | 'match' | 'changed';
export declare function showAttestation(planFile: string, root?: string): PlanAttestationEntry | undefined;
/**
 * Remove the attested version of a plan file from the registry. Returns false when the plan had none.
 */
export declare function clearAttestation(planFile: string, root?: string): boolean;
export declare class PlanAttestTargetError extends Error {
}
/**
 * Pick the plan file an attest operation acts on. `target` is `root` (the legacy single-plan brief), a plan id
 * (`.omc/ultragoal/plans/<id>/brief.md`), or undefined: the only PRD under the plans directory. With several PRDs
 * the error lists them. A target that does not resolve throws and never falls back to another plan.
 */
export declare function resolveAttestTarget(target: string | undefined, root?: string): string;
/**
 * Compare the current text of a plan file with its attested version.
 * `none`: the plan has no entry. `match`: the attested text, or for a checkbox-only entry any tick state of it.
 * `changed`: anything else, including a file that can no longer be read.
 */
export declare function checkPlanAttestation(planFile: string, root?: string): PlanAttestationStatus;
