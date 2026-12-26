/**
 * Provider-neutral sandbox snapshot and fork SPI.
 *
 * Record shapes and fidelity tiers follow the loopx RFC provider-neutral-sandbox-snapshot-fork-spi-v0 (Apache-2.0).
 * The local_worktree provider, added in a later part of this change, is the only one; a provider adds what its backend can do.
 */

export type SandboxProviderId = 'local_worktree';

/** Fidelity tiers, from the least to the most faithful. */
export const FIDELITY_TIERS = [
  'filesystem_only',
  'filesystem_and_env',
  'process_tree_quiesced',
  'microvm_memory_exact',
] as const;
export type FidelityTier = (typeof FIDELITY_TIERS)[number];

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
  | 'unsafe_branch_location'
  | 'branch_has_descendants'
  | 'branch_has_snapshots'
  | 'submodule_dirty'
  | 'embedded_repository'
  | 'merge_source_unknown'
  | 'merge_target_unknown'
  | 'merge_dirty_overlap'
  | 'merge_unsupported_change'
  | 'merge_in_progress'
  | 'merge_conflict_binary'
  | 'merge_ignored_change'
  | 'merge_apply_failed';

export class SandboxError extends Error {
  constructor(readonly code: SandboxErrorCode, message: string) {
    super(message);
    this.name = 'SandboxError';
  }
}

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

/** Whether a provider whose peak is `peak` reaches the requested tier. The order is the order of FIDELITY_TIERS. */
export function isTierAchievable(requested: FidelityTier, peak: FidelityTier): boolean {
  return FIDELITY_TIERS.indexOf(requested) <= FIDELITY_TIERS.indexOf(peak);
}

/** Checks a snapshot request before it runs: a tier above the provider peak is unavailable. */
export function assertSnapshotRequest(
  handle: SandboxHandle,
  target: FidelityTier,
  peak: FidelityTier,
): void {
  if (!isTierAchievable(target, peak)) {
    throw new SandboxError(
      'fidelity_unavailable',
      `${handle.provider_id} reaches ${peak} at most; ${target} is not available`,
    );
  }
}
