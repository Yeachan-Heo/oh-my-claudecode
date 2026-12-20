import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { findSnapshot, readRegistry, type SandboxRegistry, type SnapshotRecord } from '../registry.js';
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

describe('sandbox registry: readRegistry', () => {
  it('rejects a snapshot record whose descriptor is missing required fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-sandbox-registry-'));
    const path = join(dir, 'registry.json');
    try {
      const record = snapshotRecord(REF_A);
      writeFileSync(
        path,
        JSON.stringify({
          snapshots: {
            [REF_A]: {
              provider_id: record.provider_id,
              native_ref: record.native_ref,
              descriptor: {},
              holders: ['parent'],
            },
          },
          branches: {},
        }),
      );

      expect(codeOf(() => readRegistry(path))).toBe('registry_invalid');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts a snapshot record with every required field', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-sandbox-registry-'));
    const path = join(dir, 'registry.json');
    try {
      const registry = registryWith(REF_A);
      writeFileSync(path, JSON.stringify(registry));

      expect(readRegistry(path)).toEqual(registry);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
