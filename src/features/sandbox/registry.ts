/**
 * Sandbox registry: `.omc/state/sandbox/registry.json`.
 *
 * Snapshots are held by holder tokens: the parent holds the snapshot once it is taken, and each branch holds it
 * while it lives. A snapshot goes when its last holder is dropped, so one branch leaving never removes a snapshot
 * another holder still uses. The file is rewritten whole, through a temporary file and a rename.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import {
  SandboxError,
  type FidelityTier,
  type SandboxListing,
  type SandboxProviderId,
  type SandboxSnapshotDescriptor,
  type SandboxState,
} from './spi.js';

export const PARENT_HOLDER = 'parent';
export const branchHolder = (branchIsolationId: string): string => `branch:${branchIsolationId}`;

export interface SnapshotRecord {
  readonly provider_id: SandboxProviderId;
  /** The provider's own handle for the snapshot: a commit id (local_worktree) or an image id (docker_oci). */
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

/** A sandbox that a provider tracks itself (docker_oci containers): its state is ours to keep. */
export interface SandboxRecord {
  readonly provider_id: SandboxProviderId;
  state: SandboxState;
}

export interface SandboxRegistry {
  /** Keyed by the provider's native ref. */
  snapshots: Record<string, SnapshotRecord>;
  /** Keyed by branch_isolation_id. */
  branches: Record<string, BranchRecord>;
  /** Keyed by sandbox_id. */
  sandboxes: Record<string, SandboxRecord>;
}

export function readRegistry(path: string): SandboxRegistry {
  if (!existsSync(path)) return { snapshots: {}, branches: {}, sandboxes: {} };
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SandboxRegistry>;
  return { snapshots: parsed.snapshots ?? {}, branches: parsed.branches ?? {}, sandboxes: parsed.sandboxes ?? {} };
}

export function writeRegistry(path: string, registry: SandboxRegistry): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`);
  renameSync(temporary, path);
}

/**
 * Finds a snapshot by its short id or by a prefix of its native ref. Returns undefined when none matches; throws
 * when a prefix matches more than one snapshot, because a guess could fork the wrong one.
 */
export function findSnapshot(
  registry: SandboxRegistry,
  id: string,
): { readonly ref: string; readonly record: SnapshotRecord } | undefined {
  if (!/^[0-9a-f]{4,64}$/.test(id)) return undefined;
  const matches = Object.entries(registry.snapshots).filter(
    ([ref, record]) => ref.startsWith(id) || record.descriptor.snapshot_id.startsWith(id),
  );
  if (matches.length > 1) {
    throw new SandboxError('snapshot_ambiguous', `snapshot id "${id}" matches more than one snapshot; use more characters`);
  }
  const [match] = matches;
  return match ? { ref: match[0], record: match[1] } : undefined;
}

/**
 * Drops one holder of a snapshot. Returns the snapshot record when the last holder went, so the caller can remove
 * the provider's copy; returns undefined when the snapshot is still held or was not there (a no-op).
 */
export function dropHolder(registry: SandboxRegistry, ref: string, holder: string): SnapshotRecord | undefined {
  const record = registry.snapshots[ref];
  if (!record) return undefined;
  record.holders = record.holders.filter((name) => name !== holder);
  if (record.holders.length > 0) return undefined;
  delete registry.snapshots[ref];
  return record;
}

/** The snapshots and branches one provider holds, in the shape `list` shows them. */
export function listProvider(registry: SandboxRegistry, providerId: SandboxProviderId): SandboxListing {
  const snapshots = Object.values(registry.snapshots)
    .filter((record) => record.provider_id === providerId)
    .map((record) => record.descriptor);
  const branches = Object.values(registry.branches)
    .filter((branch) => branch.provider_id === providerId)
    .map((branch) => ({
      branch_isolation_id: branch.branch_isolation_id,
      snapshot_id: branch.snapshot_id,
      provider_id: branch.provider_id,
      location: branch.location,
      egress_policy_id: branch.egress_policy_id,
      achieved_fidelity: branch.achieved_fidelity,
    }));
  return { snapshots, branches };
}
