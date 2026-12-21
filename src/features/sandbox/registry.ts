/**
 * Sandbox registry: `.omc/state/sandbox/registry-<key>.json`, one file per repository (see registryPathFor).
 *
 * Snapshots are held by holder tokens: the parent holds the snapshot once it is taken, and each branch holds it
 * while it lives. A snapshot goes when its last holder is dropped, so one branch leaving never removes a snapshot
 * another holder still uses. The file is rewritten whole, through a temporary file and a rename. The caller holds the
 * registry lock around each read-modify-write.
 */

import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { z } from 'zod';
import { readRegularFile } from '../../../scripts/lib/regular-file.mjs';
import {
  FIDELITY_TIERS,
  SandboxError,
  type FidelityTier,
  type SandboxListing,
  type SandboxProviderId,
  type SandboxSnapshotDescriptor,
} from './spi.js';

export const PARENT_HOLDER = 'parent';
export const branchHolder = (branchIsolationId: string): string => `branch:${branchIsolationId}`;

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

const providerIdSchema = z.enum(['local_worktree']);
const fidelityTierSchema = z.enum(FIDELITY_TIERS);
/** A snapshot id as `fork` and `release` accept it: a hex prefix of the short id or of the native ref. */
const snapshotLookupSchema = z.string().regex(/^[0-9a-f]{4,64}$/);

/**
 * Every field of a descriptor is read later: `findSnapshot` matches on `snapshot_id`, and `list` hands the descriptor
 * out as is, so a partial descriptor fails here rather than in a lookup.
 */
const snapshotDescriptorSchema = z
  .object({
    snapshot_id: z.string(),
    parent_sandbox_id: z.string(),
    fidelity_tier: fidelityTierSchema,
    rootfs_digest: z.string(),
    byte_size: z.number().finite(),
  })
  .passthrough();

const modulePinSchema = z.object({
  // The provider resolves and checks this relative path against the owning repository's module stores before using it.
  store: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{4,64}$/),
});

const snapshotRecordSchema = z
  .object({
    provider_id: providerIdSchema,
    native_ref: z.string(),
    descriptor: snapshotDescriptorSchema,
    holders: z.array(z.string()),
    module_pins: z.array(modulePinSchema).default([]),
  })
  .passthrough();

const branchRecordSchema = z
  .object({
    provider_id: providerIdSchema,
    branch_isolation_id: z.string(),
    snapshot_id: z.string(),
    snapshot_ref: z.string(),
    location: z.string(),
    egress_policy_id: z.string().nullable(),
    achieved_fidelity: fidelityTierSchema,
  })
  .passthrough();

/** The registry as it is read, so a damaged file fails with `registry_invalid` instead of a crash in a later lookup. */
const registrySchema: z.ZodType<SandboxRegistry, z.ZodTypeDef, unknown> = z.object({
  // Snapshots are keyed by the native ref, and that key is the ref the provider deletes, so a record that names
  // another ref would drop a snapshot from the file and leave its commit behind.
  snapshots: z
    .record(z.string(), snapshotRecordSchema)
    .refine(
      (snapshots) => Object.entries(snapshots).every(([ref, record]) => record.native_ref === ref),
      'a snapshot record must be keyed by its native_ref',
    ),
  branches: z.record(z.string(), branchRecordSchema),
  pending_ref_removals: z.array(z.string().regex(/^[0-9a-f]{40,64}$/)).default([]),
  pending_module_pin_removals: z.array(modulePinSchema).default([]),
});

/** Checks the fields the provider reads, so a damaged file fails with a clear error instead of a crash later. */
export function readRegistry(path: string): SandboxRegistry {
  let text: string;
  try {
    text = readRegularFile(path);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') {
      return { snapshots: {}, branches: {}, pending_ref_removals: [], pending_module_pin_removals: [] };
    }
    throw new SandboxError(
      'registry_invalid',
      `sandbox registry ${path} is not a readable regular file (${(error as Error).message}); fix or remove it`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new SandboxError('registry_invalid', `sandbox registry ${path} is not valid JSON (${(error as Error).message}); fix or remove it`);
  }
  const result = registrySchema.safeParse(parsed);
  if (!result.success) {
    const [issue] = result.error.issues;
    const where = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    throw new SandboxError(
      'registry_invalid',
      `sandbox registry ${path} has an unexpected shape (${where}${issue.message}); fix or remove it`,
    );
  }
  return result.data;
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
  if (!snapshotLookupSchema.safeParse(id).success) return undefined;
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
