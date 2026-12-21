/**
 * Types of the provider-neutral sandbox snapshot and fork SPI and of the repository registry.
 */

export type SandboxProviderId = 'local_worktree';

/** Fidelity tiers, from the least to the most faithful. */
export type FidelityTier =
  | 'filesystem_only'
  | 'filesystem_and_env'
  | 'process_tree_quiesced'
  | 'microvm_memory_exact';

export interface SandboxHandle {
  readonly sandbox_id: string;
  readonly provider_id: SandboxProviderId;
}

export interface SandboxSnapshotDescriptor {
  /** Short id shown to the user; resolves to one snapshot by prefix. */
  readonly snapshot_id: string;
  readonly parent_sandbox_id: string;
  readonly fidelity_tier: FidelityTier;
  /** Digest of the captured filesystem (a git tree id for local_worktree). */
  readonly rootfs_digest: string;
  readonly byte_size: number;
}

export interface SandboxBranchHandle {
  readonly branch_isolation_id: string;
  readonly snapshot_id: string;
  readonly provider_id: SandboxProviderId;
  /** Where the branch lives: a worktree path. */
  readonly location: string;
  /** Egress policy the branch runs under, or null when the provider does not enforce one. */
  readonly egress_policy_id: string | null;
  readonly achieved_fidelity: FidelityTier;
}

export interface SnapshotRequest {
  readonly target_tier: FidelityTier;
}

/** Stable error codes. The message is for people; the code is for callers and tests. */
export type SandboxErrorCode =
  | 'snapshot_not_found'
  | 'snapshot_ambiguous'
  | 'fidelity_unavailable'
  | 'git_failed'
  | 'registry_invalid'
  | 'unsafe_branch_location';

export interface SandboxListing {
  readonly snapshots: readonly SandboxSnapshotDescriptor[];
  readonly branches: readonly SandboxBranchHandle[];
}

export interface SandboxProvider {
  readonly id: SandboxProviderId;
  /** The most faithful tier this provider reaches. */
  readonly peakTier: FidelityTier;
  snapshot(handle: SandboxHandle, request: SnapshotRequest): SandboxSnapshotDescriptor;
  fork(snapshotId: string): SandboxBranchHandle;
  /** Removes a branch. Returns false when there was no such branch, so nothing was removed. */
  destroy(branchIsolationId: string): boolean;
  /**
   * Releases the parent holder of a snapshot; the snapshot goes once no holder is left. Returns false when the
   * snapshot is unknown or the parent does not hold it, so nothing was released.
   */
  release(snapshotId: string): boolean;
  list(): SandboxListing;
}

export interface SnapshotRecord {
  readonly provider_id: SandboxProviderId;
  /** The provider's own handle for the snapshot: the commit id of the shadow checkpoint. */
  readonly native_ref: string;
  readonly descriptor: SandboxSnapshotDescriptor;
  holders: string[];
}

export interface BranchRecord {
  readonly provider_id: SandboxProviderId;
  readonly branch_isolation_id: string;
  readonly snapshot_id: string;
  readonly snapshot_ref: string;
  readonly location: string;
  readonly egress_policy_id: string | null;
  readonly achieved_fidelity: FidelityTier;
}

export interface SandboxRegistry {
  /** Keyed by the provider's native ref. */
  snapshots: Record<string, SnapshotRecord>;
  /** Keyed by branch_isolation_id. */
  branches: Record<string, BranchRecord>;
}
