export interface PlanAttestOptions {
    checkboxOnly?: boolean;
}
/**
 * `omc plan attest <file> [--checkbox-only]`: records the file's current text as its attested version
 * in the project's plan attestation registry. A refusal or an unreadable registry prints one line and sets exit code 1.
 */
export declare function planAttestCommand(file: string, options: PlanAttestOptions): void;
