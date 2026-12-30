/**
 * The owner's CI evidence policy: which repository, workflow, branch and commit a passing run must name,
 * which jobs and steps must have succeeded, and the SHA-256 of the files pinned in the tree.
 * Design follows secure-planning/V5.md (MIT).
 */
export interface CiPolicy {
    repository: string;
    repositoryId: number;
    workflowId: number;
    workflowPath: string;
    branch: string;
    commit: string;
    /** Job name to the names of the steps that must have succeeded in that job. */
    checks: Record<string, string[]>;
    /** Path in the commit to the SHA-256 of its content. */
    pins: Record<string, string>;
}
export declare const CI_POLICY_LIMITS: {
    readonly pins: 32;
    readonly checks: 32;
    readonly steps: 32;
    readonly jobs: 100;
    readonly maxResultAgeMs: number;
};
/** Parses and checks a policy document. Any missing field, unknown field or exceeded limit is an error. */
export declare function parseCiPolicy(text: string): CiPolicy;
/** Reads a policy file, refusing files over the document limit before reading them. */
export declare function readCiPolicy(file: string): CiPolicy;
