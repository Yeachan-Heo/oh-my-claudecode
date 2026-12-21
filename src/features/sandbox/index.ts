/**
 * Sandbox snapshots and forks: the provider SPI and the local_worktree provider.
 *
 * A snapshot is a provider's resting copy of a sandbox; a fork is a branch that runs on one. Consumers take a
 * provider from `createLocalWorktreeProvider` and drive it through `SandboxProvider`.
 */

export {
  FIDELITY_TIERS,
  SandboxError,
  assertSnapshotRequest,
  isTierAchievable,
} from './spi.js';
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
} from './spi.js';

export { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider, registryKeyFor, registryPathFor } from './local-worktree.js';