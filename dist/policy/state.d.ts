/**
 * The current policy state of a repository, and its comparison with the accepted state. Shared by the command line
 * (`omc policy accept`, `watch`) and the session hooks (the drift notice), so both read the same evidence.
 */
import { type PolicyAttestation } from './attestation.js';
import { type EvidenceOptions } from './evidence.js';
import type { OmcStateSource } from './omc-state.js';
import type { PolicyFinding } from './types.js';
/** What a check reads beyond the policy file: the team role checked, and the OMC state (the repository's by default). */
export interface PolicyCheckScope {
    role?: string;
    omc?: OmcStateSource;
}
export interface PolicyState {
    findings: PolicyFinding[];
    attestation: PolicyAttestation;
}
export interface AcceptedComparison {
    /** 0 the state is the accepted one, 1 it differs, 2 there is nothing to compare (no policy file, nothing accepted). */
    code: number;
    lines: string[];
    /** The attestation hash of the current state, when there is one. Two different drifts differ here even if the lines match. */
    attestationHash?: string;
}
/**
 * The findings and the attestation of the policy file in `cwd`, or null when there is no policy file. An invalid file
 * gives only its own findings; the attestation covers the file as written either way.
 */
export declare function evaluatePolicyState(cwd: string, evidence?: EvidenceOptions, scope?: PolicyCheckScope): PolicyState | null;
/** Compares the current state of `cwd` with the accepted state. A malformed accepted state throws. */
export declare function compareWithAccepted(cwd: string, evidence?: EvidenceOptions): AcceptedComparison;
