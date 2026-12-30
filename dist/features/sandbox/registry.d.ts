/**
 * Sandbox registry: `.omc/state/sandbox/registry-<key>.json`, one file per repository (see registryPathFor).
 *
 * Snapshots are held by holder tokens: the parent holds the snapshot once it is taken, and each branch holds it
 * while it lives. A snapshot goes when its last holder is dropped, so one branch leaving never removes a snapshot
 * another holder still uses. The file is rewritten whole, through a temporary file and a rename. The caller holds the
 * registry lock around each read-modify-write.
 */
import { type FidelityTier, type SandboxListing, type SandboxProviderId, type SandboxSnapshotDescriptor } from './spi.js';
export declare const PARENT_HOLDER = "parent";
export declare const branchHolder: (branchIsolationId: string) => string;
/** A captured module commit a snapshot pinned in that module's own object store. */
export interface ModulePin {
    /** The module's git directory, relative to the repository's own git directory. */
    readonly store: string;
    readonly commit: string;
}
export interface SnapshotRecord {
    readonly provider_id: SandboxProviderId;
    /** The provider's own handle for the snapshot: the commit id of the shadow checkpoint. */
    readonly native_ref: string;
    readonly descriptor: SandboxSnapshotDescriptor;
    holders: string[];
    /** The module commits this snapshot keeps reachable; a fork materializes them from these stores. */
    module_pins: ModulePin[];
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
    /**
     * Native refs of snapshots whose last holder is gone and whose retention ref could not be deleted yet. Removing the
     * record and queuing the deletion in one write keeps the removal retryable after a Git error (a stale ref lock, for
     * instance). Only commit ids are stored; the provider rebuilds its own ref namespace, so a damaged file can never
     * name another ref.
     */
    pending_ref_removals: string[];
    /**
     * Module pins whose last holder is gone and whose ref deletion has not succeeded yet. Removing them from the snapshot
     * record and queuing them in one write keeps a failed deletion retryable (a stale ref lock, say). Each store is
     * checked against the owning repository's module stores before any ref is deleted.
     */
    pending_module_pin_removals: ModulePin[];
}
/** Checks the fields the provider reads, so a damaged file fails with a clear error instead of a crash later. */
export declare function readRegistry(path: string): SandboxRegistry;
export declare function writeRegistry(path: string, registry: SandboxRegistry): void;
/**
 * Finds a snapshot by its short id or by a prefix of its native ref. Returns undefined when none matches; throws
 * when a prefix matches more than one snapshot, because a guess could fork the wrong one.
 */
export declare function findSnapshot(registry: SandboxRegistry, id: string): {
    readonly ref: string;
    readonly record: SnapshotRecord;
} | undefined;
/**
 * Drops one holder of a snapshot. Returns the snapshot record when the last holder went, so the caller can remove
 * the provider's copy; returns undefined when the snapshot is still held or was not there (a no-op).
 */
export declare function dropHolder(registry: SandboxRegistry, ref: string, holder: string): SnapshotRecord | undefined;
/** The snapshots and branches one provider holds, in the shape `list` shows them. */
export declare function listProvider(registry: SandboxRegistry, providerId: SandboxProviderId): SandboxListing;
