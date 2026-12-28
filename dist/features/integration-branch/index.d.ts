/**
 * Integration branch: one local branch rebuilt from an ordered list of source
 * branches, with drift detection against the last sync receipt.
 *
 * Ported from loopx `loopx/capabilities/integration_branch/core.py` (Apache-2.0).
 * The port keeps the fail-closed contract: the candidate is built in a
 * temporary detached worktree, and the local integration branch moves only
 * after every merge succeeded. Nothing here pushes, changes the source or base
 * refs, or opens a pull request. The plan is local, git-ignored state under the
 * OMC state root.
 */
import type { CandidateSource, IntegrationPlan, ResolvedState } from './plan.js';
export { IntegrationBranchError } from './git.js';
export { configureIntegrationBranch, PLAN_SCHEMA_VERSION } from './plan.js';
export type { CandidateSource, ConfigureOptions, ConfigurePayload, IntegrationPlan, ResolvedRef, ResolvedState, SyncReceipt, } from './plan.js';
export interface DriftReason {
    kind: string;
    [field: string]: unknown;
}
export interface RemoteRefresh {
    requested: boolean;
    remotes: string[];
}
export interface StatusPayload {
    ok: true;
    schema_version: string;
    status: 'in_sync' | 'drifted';
    sync_required: boolean;
    plan_file: string;
    plan: IntegrationPlan;
    resolved: ResolvedState;
    drift_reasons: DriftReason[];
    remote_refresh: RemoteRefresh;
    write_boundary: string;
}
export interface StatusOptions {
    repoPath: string;
    refreshRemotes?: boolean;
}
/**
 * Compare the base, the sources and the integration head with the last sync receipt.
 *
 * `refreshRemotes` fetches only the configured remote-tracking refs before resolving.
 */
export declare function integrationBranchStatus(options: StatusOptions): StatusPayload;
export interface SyncOptions {
    repoPath: string;
    /** A manually resolved candidate commit, used instead of building one. */
    candidateRef?: string;
    refreshRemotes?: boolean;
    execute?: boolean;
}
export interface SyncPayload {
    ok: boolean;
    schema_version: string;
    status: 'already_in_sync' | 'preview_ready' | 'synced' | 'merge_failed';
    executed: boolean;
    updated: boolean;
    candidate_sha?: string | null;
    candidate_tree_sha?: string | null;
    candidate_source?: CandidateSource;
    source_ref?: string;
    source_sha?: string;
    error?: string;
    conflicted_files?: string[];
    integration_unchanged?: boolean;
    /** The integration head that the candidate lacks; set on a preview, and execution refuses to move the branch past it. */
    dropped_integration_sha?: string | null;
    status_packet: StatusPayload;
    write_boundary?: string;
}
/**
 * Build the candidate that merges the base and the exact source heads in order.
 *
 * Without `execute` the candidate is only reported. With `execute` the local integration
 * branch moves after every merge succeeded, and the receipt is written and read back.
 */
export declare function syncIntegrationBranch(options: SyncOptions): SyncPayload;
