import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { findSnapshot, readRegistry, writeRegistry, type SandboxRegistry, type SnapshotRecord } from '../registry.js';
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

describe('sandbox registry: writeRegistry', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  it.skipIf(process.platform === 'win32')('does not follow a symlink pre-created at the old temporary path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-sandbox-registry-'));
    dirs.push(dir);
    const path = join(dir, 'registry.json');
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'keep\n');
    symlinkSync(victim, `${path}.${process.pid}.tmp`);

    writeRegistry(path, registryWith(REF_A));

    expect(readFileSync(victim, 'utf8')).toBe('keep\n');
    expect(lstatSync(path).isFile()).toBe(true);
    expect(readRegistry(path).snapshots[REF_A]?.descriptor.snapshot_id).toBe(REF_A.slice(0, 12));
  });
});
