/**
 * Provider-neutral sandbox snapshot and fork SPI.
 *
 * Record shapes and fidelity tiers follow the loopx RFC provider-neutral-sandbox-snapshot-fork-spi-v0 (Apache-2.0).
 * The local_worktree provider, added in a later part of this change, is the only one; a provider adds what its backend can do.
 */

import { FIDELITY_TIERS } from './constants.js';
import type {
  FidelityTier,
  SandboxErrorCode,
  SandboxHandle,
} from './types.js';

export { FIDELITY_TIERS } from './constants.js';
export type {
  FidelityTier,
  SandboxBranchHandle,
  SandboxErrorCode,
  SandboxHandle,
  SandboxListing,
  SandboxProvider,
  SandboxProviderId,
  SandboxSnapshotDescriptor,
  SnapshotRequest,
} from './types.js';

export class SandboxError extends Error {
  constructor(readonly code: SandboxErrorCode, message: string) {
    super(message);
    this.name = 'SandboxError';
  }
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
