import { describe, expect, it } from 'vitest';
import {
  FIDELITY_TIERS,
  SandboxError,
  assertSnapshotRequest,
  isTierAchievable,
  type SandboxHandle,
} from '../spi.js';

const handle: SandboxHandle = { sandbox_id: 'sbx', provider_id: 'local_worktree' };

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof SandboxError ? error.code : 'not-a-sandbox-error';
  }
  return undefined;
}

describe('fidelity tiers', () => {
  it('lists the tiers from the least to the most faithful', () => {
    expect(FIDELITY_TIERS).toEqual([
      'filesystem_only',
      'filesystem_and_env',
      'process_tree_quiesced',
      'microvm_memory_exact',
    ]);
  });

  it('ranks every pair of tiers by their order in FIDELITY_TIERS', () => {
    for (const requested of FIDELITY_TIERS) {
      for (const peak of FIDELITY_TIERS) {
        expect(isTierAchievable(requested, peak)).toBe(FIDELITY_TIERS.indexOf(requested) <= FIDELITY_TIERS.indexOf(peak));
      }
    }
  });

  it('reaches the top tiers as requests', () => {
    expect(isTierAchievable('process_tree_quiesced', 'microvm_memory_exact')).toBe(true);
    expect(isTierAchievable('microvm_memory_exact', 'process_tree_quiesced')).toBe(false);
    expect(isTierAchievable('microvm_memory_exact', 'microvm_memory_exact')).toBe(true);
  });

  it('achieves a requested tier only at or below the provider peak', () => {
    expect(isTierAchievable('filesystem_only', 'filesystem_only')).toBe(true);
    expect(isTierAchievable('filesystem_only', 'filesystem_and_env')).toBe(true);
    expect(isTierAchievable('filesystem_and_env', 'filesystem_only')).toBe(false);
  });
});

describe('assertSnapshotRequest', () => {
  it('accepts a tier at or below the provider peak', () => {
    expect(codeOf(() => assertSnapshotRequest(handle, 'filesystem_only', 'filesystem_only'))).toBeUndefined();
    expect(codeOf(() => assertSnapshotRequest(handle, 'filesystem_only', 'filesystem_and_env'))).toBeUndefined();
  });

  it('reports fidelity_unavailable for a tier above what the provider reaches', () => {
    expect(codeOf(() => assertSnapshotRequest(handle, 'process_tree_quiesced', 'filesystem_and_env')))
      .toBe('fidelity_unavailable');
  });
});
