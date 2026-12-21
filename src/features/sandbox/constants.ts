import type { FidelityTier } from './types.js';

/** Fidelity tiers, from the least to the most faithful. */
export const FIDELITY_TIERS = [
  'filesystem_only',
  'filesystem_and_env',
  'process_tree_quiesced',
  'microvm_memory_exact',
] as const satisfies readonly FidelityTier[];

export const PARENT_HOLDER = 'parent';
export const branchHolder = (branchIsolationId: string): string => `branch:${branchIsolationId}`;
