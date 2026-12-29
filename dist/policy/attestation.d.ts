/**
 * The attestation of a policy state. Four sha256 hashes describe it: the policy text, the evidence (the settings and the
 * MCP server definitions, without the files they were read from), the findings, and `attestationHash`, the digest of
 * the other three. The check time is stored next to an accepted state but is never hashed.
 *
 * `omc policy accept` writes the attestation of a state that has no findings to `.omc/policy-accepted.json`;
 * `omc policy watch` compares the current attestation with it.
 */
import type { PolicyEvidence } from './evidence.js';
import type { PolicyFinding } from './types.js';
export declare const ACCEPTED_RELATIVE_PATH: string;
export declare const ATTESTATION_MISMATCH_CHECK = "policy/attestation-hash-mismatch";
export interface PolicyAttestation {
    policyHash: string;
    evidenceHash: string;
    findingsHash: string;
    attestationHash: string;
}
export interface AcceptedState extends PolicyAttestation {
    checkedAt: string;
}
export interface AttestInput {
    /** The policy file as written. */
    policyText: string;
    evidence: PolicyEvidence;
    findings: PolicyFinding[];
}
/**
 * The attestation of one policy state. Keys are ordered by code unit, not by locale, so a digest made under one locale
 * is the same under another. The evidence hash covers every key of every settings file, not only the keys the policy
 * reads: an unrelated change (a theme, a model) is a change of the state, and the notice says so.
 */
export declare function attestPolicy(input: AttestInput): PolicyAttestation;
/** The accepted state at `path`, or null when none was accepted. A file that is not a complete state throws. */
export declare function readAcceptedState(path: string): AcceptedState | null;
/** Writes the accepted state atomically, with the check time; the hashes are the attestation itself. */
export declare function writeAcceptedState(path: string, attestation: PolicyAttestation, checkedAt: Date): void;
