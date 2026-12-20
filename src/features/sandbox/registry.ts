/**
 * Sandbox registry: `.omc/state/sandbox/registry-<key>.json`, one file per repository (see registryPathFor).
 *
 * Snapshots are held by holder tokens: the parent holds the snapshot once it is taken, and each branch holds it
 * while it lives. A snapshot goes when its last holder is dropped, so one branch leaving never removes a snapshot
 * another holder still uses. The file is rewritten whole, through a temporary file and a rename. The caller holds the
 * registry lock around each read-modify-write.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import {
  FIDELITY_TIERS,
  SandboxError,
  type FidelityTier,
  type SandboxListing,
  type SandboxProviderId,
  type SandboxSnapshotDescriptor,
} from './spi.js';

const FIDELITY_TIER_NAMES: ReadonlySet<string> = new Set(FIDELITY_TIERS);

export const PARENT_HOLDER = 'parent';
export const branchHolder = (branchIsolationId: string): string => `branch:${branchIsolationId}`;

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFidelityTier(value: unknown): value is FidelityTier {
  return typeof value === 'string' && FIDELITY_TIER_NAMES.has(value);
}

/**
 * Every field of a descriptor is read later: `findSnapshot` matches on `snapshot_id`, and `list` hands the descriptor
 * out as is. A partial descriptor must fail the registry check, not a match with a raw TypeError.
 */
function isSnapshotDescriptor(value: unknown): value is SandboxSnapshotDescriptor {
  return (
    isRecord(value) &&
    typeof value.snapshot_id === 'string' &&
    typeof value.parent_sandbox_id === 'string' &&
    isFidelityTier(value.fidelity_tier) &&
    typeof value.rootfs_digest === 'string' &&
    typeof value.byte_size === 'number' &&
    Number.isFinite(value.byte_size)
  );
}

function isSnapshotRecord(value: unknown): value is SnapshotRecord {
  return (
    isRecord(value) &&
    typeof value.provider_id === 'string' &&
    typeof value.native_ref === 'string' &&
    isSnapshotDescriptor(value.descriptor) &&
    Array.isArray(value.holders) &&
    value.holders.every((holder) => typeof holder === 'string')
  );
}

function isBranchRecord(value: unknown): value is BranchRecord {
  return (
    isRecord(value) &&
    typeof value.branch_isolation_id === 'string' &&
    typeof value.provider_id === 'string' &&
    typeof value.snapshot_id === 'string' &&
    typeof value.snapshot_ref === 'string' &&
    typeof value.location === 'string' &&
    (value.egress_policy_id === null || typeof value.egress_policy_id === 'string') &&
    isFidelityTier(value.achieved_fidelity)
  );
}

/** Checks the fields the provider reads, so a damaged file fails with a clear error instead of a crash later. */
function isRegistryShape(value: unknown): value is SandboxRegistry {
  if (!isRecord(value) || !isRecord(value.snapshots) || !isRecord(value.branches)) return false;
  // Snapshots are keyed by the native ref, and that key is the ref the provider deletes, so a record that names
  // another ref would drop a snapshot from the file and leave its commit behind.
  const snapshotsValid = Object.entries(value.snapshots).every(
    ([ref, record]) => isSnapshotRecord(record) && record.native_ref === ref,
  );
  const branchesValid = Object.values(value.branches).every(isBranchRecord);
  return snapshotsValid && branchesValid;
}

export function readRegistry(path: string): SandboxRegistry {
  if (!existsSync(path)) return { snapshots: {}, branches: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new SandboxError('registry_invalid', `sandbox registry ${path} is not valid JSON (${(error as Error).message}); fix or remove it`);
  }
  if (!isRegistryShape(parsed)) {
    throw new SandboxError('registry_invalid', `sandbox registry ${path} has an unexpected shape; fix or remove it`);
  }
  return parsed;
}

export function writeRegistry(path: string, registry: SandboxRegistry): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`);
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Never written, or already gone: the error to report is the write's.
    }
    throw error;
  }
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
