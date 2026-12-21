/**
 * Sandbox feature barrel: provider-neutral snapshot and fork SPI, the local_worktree provider and the repository registry.
 */
export {
  FIDELITY_TIERS,
  PARENT_HOLDER,
  branchHolder,
} from './constants.js';
export {
  SandboxError,
  assertSnapshotRequest,
  isTierAchievable,
} from './spi.js';
export {
  dropHolder,
  findSnapshot,
  listProvider,
  readRegistry,
  writeRegistry,
} from './registry.js';
export {
  LOCAL_WORKTREE_HANDLE,
  createLocalWorktreeProvider,
  registryPathFor,
} from './local-worktree.js';
export type {
  BranchRecord,
  FidelityTier,
  SandboxBranchHandle,
  SandboxErrorCode,
  SandboxHandle,
  SandboxListing,
  SandboxProvider,
  SandboxProviderId,
  SandboxRegistry,
  SandboxSnapshotDescriptor,
  SnapshotRecord,
  SnapshotRequest,
} from './types.js';
