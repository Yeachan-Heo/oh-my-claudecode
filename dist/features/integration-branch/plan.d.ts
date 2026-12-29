/**
 * Integration branch plan persistence, validation, upstream resolution and configure entry point.
 */
export declare const PLAN_SCHEMA_VERSION = "omc_integration_branch_plan_v0";
export type CandidateSource = 'built' | 'incremental' | 'remote_reconciled' | 'supplied';
export interface ResolvedRef {
    ref: string;
    sha: string;
}
export interface SyncReceipt {
    base_sha: string;
    integration_sha: string;
    candidate_tree_sha: string;
    candidate_source: CandidateSource;
    /**
     * Whether the integration head holds commits that a rebuild from the base, the upstream and the sources would not
     * reproduce: those of a supplied candidate, and of a sync that started from such a head. Only a head without them is
     * rebuilt freely. A receipt without the field counts as true.
     */
    carries_supplied: boolean;
    sources: ResolvedRef[];
}
export interface IntegrationPlan {
    schema_version: string;
    base_ref: string;
    integration_branch: string;
    source_refs: string[];
    last_sync: SyncReceipt | null;
}
export interface ResolvedState {
    base: ResolvedRef;
    integration: {
        branch: string;
        sha: string | null;
        /** The configured upstream of the integration branch, when it has one. */
        upstream: {
            remote: string;
            ref: string;
            sha: string | null;
        } | null;
    };
    sources: ResolvedRef[];
}
export interface ConfigureOptions {
    repoPath: string;
    baseRef: string;
    integrationBranch: string;
    sourceRefs: readonly string[];
    replace?: boolean;
}
export interface ConfigurePayload {
    ok: true;
    schema_version: string;
    status: 'configured';
    changed: boolean;
    plan_file: string;
    plan: IntegrationPlan;
    resolved: ResolvedState;
    write_boundary: string;
}
export declare function planPathFor(repo: string): string;
/**
 * The plan must be untracked, git-ignored state, so it can never be committed. A plan outside the repository cannot be
 * committed either, so it needs no ignore rule; it is accepted only under OMC_STATE_DIR, the state root the user chose.
 * A plan under another root, such as a workspace marker above the repositories, would be shared by several repositories.
 */
export declare function assertIgnoredPlan(repo: string, planPath: string): void;
export declare function isSymbolicRef(repo: string, ref: string): boolean;
export declare function readPlan(repo: string, planPath: string): IntegrationPlan;
export declare function writePlan(planPath: string, plan: IntegrationPlan): void;
/** The configured upstream of the integration branch, or null when it has none (or is local-only). */
export declare function integrationUpstream(repo: string, branch: string): {
    remote: string;
    trackingRef: string;
    refspec: string;
} | null;
/** Resolve a remote-tracking ref back to its configured remote fetch refspec, including custom destinations. */
export declare function resolveRemoteRefMapping(repo: string, ref: string): {
    remote: string;
    refspec: string;
} | null;
export declare function resolvedState(repo: string, plan: IntegrationPlan): ResolvedState;
/**
 * Write the ordered integration-branch plan under the OMC state root.
 *
 * A plan with other values is refused unless `replace` is set; replacing it keeps
 * the integration head of the sync receipt (see `replacedPlan`). Nothing outside the
 * ignored plan file is written.
 */
export declare function configureIntegrationBranch(options: ConfigureOptions): ConfigurePayload;
