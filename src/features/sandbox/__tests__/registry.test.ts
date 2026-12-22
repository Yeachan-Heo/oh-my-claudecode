import { describe, expect, it } from 'vitest';
import { findSnapshot, type SandboxRegistry, type SnapshotRecord } from '../registry.js';
import { SandboxError } from '../spi.js';

const REF_A = `abcd1111${'0'.repeat(32)}`;
const REF_B = `abcd2222${'0'.repeat(32)}`;

function snapshotRecord(ref: string): SnapshotRecord {
  return {
    provider_id: 'local_worktree',
    native_ref: ref,
    descriptor: {
      snapshot_id: ref.slice(0, 12),
      parent_sandbox_id: 'worktree',
      fidelity_tier: 'filesystem_only',
      rootfs_digest: '0'.repeat(40),
      byte_size: 0,
    },
    holders: ['parent'],
    module_pins: [],
  };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof SandboxError ? error.code : 'not-a-sandbox-error';
  }
  return undefined;
}

function registryWith(...refs: string[]): SandboxRegistry {
  return {
    snapshots: Object.fromEntries(refs.map((ref) => [ref, snapshotRecord(ref)])),
    branches: {},
    pending_ref_removals: [],
    pending_module_pin_removals: [],
  };
}

describe('sandbox registry: findSnapshot', () => {
  it('finds a snapshot by a prefix of its short id or of its native ref', () => {
    const registry = registryWith(REF_A);

    expect(findSnapshot(registry, 'abcd1111')?.ref).toBe(REF_A);
    expect(findSnapshot(registry, REF_A.slice(0, 12))?.ref).toBe(REF_A);
  });

  it('returns undefined for an unknown id and for an id shorter than four characters', () => {
    const registry = registryWith(REF_A);

    expect(findSnapshot(registry, 'ffff')).toBeUndefined();
    expect(findSnapshot(registry, 'abc')).toBeUndefined();
  });

  it('refuses a prefix that matches two snapshots, and accepts a longer one that matches one', () => {
    const registry = registryWith(REF_A, REF_B);

    expect(codeOf(() => findSnapshot(registry, 'abcd'))).toBe('snapshot_ambiguous');
    expect(findSnapshot(registry, 'abcd1')?.ref).toBe(REF_A);
  });
});
