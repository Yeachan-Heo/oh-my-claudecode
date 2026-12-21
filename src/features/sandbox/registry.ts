/**
 * Sandbox registry: `.omc/state/sandbox/registry-<key>.json`, one file per repository (see registryPathFor).
 *
 * Snapshots are held by holder tokens: the parent holds the snapshot once it is taken, and each branch holds it
 * while it lives. A snapshot goes when its last holder is dropped, so one branch leaving never removes a snapshot
 * another holder still uses. The file is rewritten whole, through a temporary file and a rename. The caller holds the
 * registry lock around each read-modify-write.
 */

import { existsSync, readFileSync } from 'fs';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { SandboxError } from './spi.js';
import type {
  SandboxListing,
  SandboxProviderId,
  SandboxRegistry,
  SnapshotRecord,
} from './types.js';

export { PARENT_HOLDER, branchHolder } from './constants.js';
export type { BranchRecord, SandboxRegistry, SnapshotRecord } from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Checks the fields the provider reads, so a damaged file fails with a clear error instead of a crash later. */
function isRegistryShape(value: unknown): value is SandboxRegistry {
  if (!isRecord(value) || !isRecord(value.snapshots) || !isRecord(value.branches)) return false;
  const snapshotsValid = Object.values(value.snapshots).every(
    (record) =>
      isRecord(record) &&
      isRecord(record.descriptor) &&
      Array.isArray(record.holders) &&
      record.holders.every((holder) => typeof holder === 'string'),
  );
  const branchesValid = Object.values(value.branches).every(
    (branch) =>
      isRecord(branch) &&
      typeof branch.branch_isolation_id === 'string' &&
      typeof branch.provider_id === 'string' &&
      typeof branch.snapshot_id === 'string' &&
      typeof branch.snapshot_ref === 'string' &&
      typeof branch.location === 'string',
  );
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
  atomicWriteFileSync(path, `${JSON.stringify(registry, null, 2)}\n`);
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
