import { describe, it, expect, afterEach, vi } from 'vitest';
import { chmodSync, chownSync, mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';

const ownershipMock = vi.hoisted(() => ({ uids: new Map<string, number>(), symlinks: new Set<string>() }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const wrap = <T extends typeof actual.statSync>(fn: T) => ((path: Parameters<T>[0], options?: Parameters<T>[1]) => {
    const stat = fn(path, options as never);
    const key = String(path);
    const uid = ownershipMock.uids.get(key);
    const symlink = ownershipMock.symlinks.has(key);
    if (uid === undefined && !symlink) return stat;
    const bigint = typeof options === 'object' && options !== null && (options as { bigint?: boolean }).bigint === true;
    return new Proxy(stat as object, {
      get(target, prop) {
        if (prop === 'isSymbolicLink' && symlink) return () => true;
        if (prop === 'uid' && uid !== undefined) return bigint ? BigInt(uid) : uid;
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as T;
  return {
    ...actual,
    statSync: wrap(actual.statSync),
    lstatSync: wrap(actual.lstatSync),
  };
});
import { tmpdir } from 'os';
import { join } from 'path';
import {
  assertWorkerBinaryAttested,
  attestBinary,
  attestWorkerBinary,
  BinaryAttestationRefusedError,
  isWorkerBinaryAttestation,
  isWritableAncestor,
  verifyAttestation,
  type WorkerBinaryAttestation,
} from '../binary-attestation.js';

const roots: string[] = [];

// The user's private group is the group whose gid is the user's uid (the layout `useradd -U` makes); root has none.
const ownUid = process.getuid?.();
// A group the user belongs to that is not the user's private group, when there is one.
const canChownToSharedGroup = (process.getgroups?.() ?? []).find((gid) => gid !== ownUid);

function fixture(): { dir: string; binary: string } {
  const root = mkdtempSync(join(tmpdir(), 'omc-binary-attest-'));
  roots.push(root);
  const dir = join(root, 'bin');
  mkdirSync(dir);
  const binary = join(dir, 'codex');
  writeFileSync(binary, '#!/bin/sh\nexit 0\n');
  chmodSync(binary, 0o755);
  chmodSync(dir, 0o755);
  chmodSync(root, 0o755);
  return { dir, binary };
}

function refusalCode(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    return error instanceof BinaryAttestationRefusedError ? error.code : `unexpected:${String(error)}`;
  }
}

afterEach(() => {
  ownershipMock.uids.clear();
  ownershipMock.symlinks.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function mockOwnerUid(path: string, uid: number): void {
  ownershipMock.uids.set(path, uid);
  try {
    ownershipMock.uids.set(realpathSync(path), uid);
  } catch {
    // A removed path only needs its original key.
  }
}

describe.skipIf(process.platform === 'win32')('attestBinary', () => {
  it('attests a 0755 binary in a 0755 directory and records dev:ino and the chain', () => {
    const { binary } = fixture();
    const attestation = attestBinary(binary);
    expect(attestation.status).toBe('attested');
    if (attestation.status !== 'attested') return;
    expect(attestation.realpath).toBe(attestation.path);
    expect(attestation.mode).toBe(0o755);
    expect(attestation.chain.at(-1)?.path).toBe(join(attestation.realpath, '..'));
    expect(verifyAttestation(attestation)).toBeUndefined();
  });

  it('follows a symlink to the real binary and attests the target', () => {
    const { binary, dir } = fixture();
    const link = join(dir, 'codex-link');
    symlinkSync(binary, link);
    const attestation = attestBinary(link);
    expect(attestation.status === 'attested' && attestation.realpath).toBe(binary);
  });

  it('reports binary_replaced for a same-size in-place rewrite within the same millisecond', () => {
    const { binary } = fixture();
    const base = 1_600_000_000.1231;
    utimesSync(binary, base, base);
    const attestation = attestBinary(binary);
    writeFileSync(binary, '#!/bin/sh\nexit 1\n');
    utimesSync(binary, base + 0.0001, base + 0.0001);
    expect(refusalCode(() => verifyAttestation(attestation))).toBe('binary_replaced');
  });

  it('refuses a canonical ancestor that becomes a symlink and revalidation reports ancestor_symlink', () => {
    const { binary, dir } = fixture();
    const attestation = attestBinary(binary);
    ownershipMock.symlinks.add(dir);
    expect(refusalCode(() => attestBinary(binary))).toBe('ancestor_symlink');
    expect(refusalCode(() => verifyAttestation(attestation))).toBe('ancestor_symlink');
  });

  it('reports binary_replaced when a new file is renamed onto the same path', () => {
    const { binary } = fixture();
    const attestation = attestBinary(binary);
    writeFileSync(`${binary}.new`, '#!/bin/sh\nexit 1\n');
    chmodSync(`${binary}.new`, 0o755);
    renameSync(`${binary}.new`, binary);
    expect(refusalCode(() => verifyAttestation(attestation))).toBe('binary_replaced');
  });

  it('refuses a file writable by others', () => {
    const { binary } = fixture();
    chmodSync(binary, 0o777);
    expect(refusalCode(() => attestBinary(binary))).toBe('file_writable_by_others');
  });

  it('validates stored attestation payloads with the shared schema', () => {
    expect(isWorkerBinaryAttestation({ status: 'skipped_platform' })).toBe(true);
    expect(isWorkerBinaryAttestation({ status: 'attested', path: '/x', realpath: '/x', dev: '1', ino: '2', uid: 1,
      mode: 493, size: '3', mtimeNs: '4', chain: [{ path: '/', dev: '1', ino: '2' }] })).toBe(true);
    expect(isWorkerBinaryAttestation({ status: 'attested', path: '/x' })).toBe(false);
    expect(isWorkerBinaryAttestation({ status: 'attested', path: '/x', realpath: '/x', dev: '1', ino: '2', uid: 1,
      mode: 493, size: '3', mtimeNs: '4', chain: [{ path: '/', dev: 1, ino: '2' }] })).toBe(false);
    expect(isWorkerBinaryAttestation(null)).toBe(false);
  });

  it('refuses an executable owned by another user and reports owner_untrusted on revalidation', () => {
    const foreignUid = ownUid === 4242 ? 4241 : 4242;
    const first = fixture();
    const attestation = attestBinary(first.binary);
    mockOwnerUid(first.binary, foreignUid);
    expect(refusalCode(() => verifyAttestation(attestation))).toBe('owner_untrusted');

    const second = fixture();
    mockOwnerUid(second.binary, foreignUid);
    expect(refusalCode(() => attestBinary(second.binary))).toBe('owner_untrusted');
  });

  it('refuses an ancestor owned by another user and reports owner_untrusted on revalidation', () => {
    const foreignUid = ownUid === 4242 ? 4241 : 4242;
    const first = fixture();
    const attestation = attestBinary(first.binary);
    mockOwnerUid(first.dir, foreignUid);
    expect(refusalCode(() => verifyAttestation(attestation))).toBe('owner_untrusted');

    const second = fixture();
    mockOwnerUid(second.dir, foreignUid);
    expect(refusalCode(() => attestBinary(second.binary))).toBe('owner_untrusted');
  });

  it('reports binary_replaced when an ancestor is replaced while the executable inode is unchanged', () => {
    const { dir, binary } = fixture();
    const attestation = attestBinary(binary);
    const oldDir = `${dir}.old`;
    renameSync(dir, oldDir);
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    renameSync(join(oldDir, 'codex'), binary);
    expect(refusalCode(() => verifyAttestation(attestation))).toBe('binary_replaced');
  });

  it('reports binary_replaced when privilege bits are added after attestation', () => {
    const { binary } = fixture();
    const attestation = attestBinary(binary);
    chmodSync(binary, 0o4755);
    expect(refusalCode(() => verifyAttestation(attestation))).toBe('binary_replaced');
  });

  it('reports binary_replaced when the captured owner or mode differs on revalidation', () => {
    const { binary } = fixture();
    const attestation = attestBinary(binary);
    if (attestation.status !== 'attested') throw new Error('expected an attested binary');
    expect(refusalCode(() => verifyAttestation({ ...attestation, uid: attestation.uid + 1 }))).toBe('binary_replaced');
    expect(refusalCode(() => verifyAttestation({ ...attestation, mode: attestation.mode ^ 0o100 }))).toBe('binary_replaced');
  });

  it.skipIf(canChownToSharedGroup === undefined)('refuses a 0775 ancestor owned by the user whose group is not the user private group', () => {
    const { dir, binary } = fixture();
    chownSync(dir, -1, canChownToSharedGroup as number);
    chmodSync(dir, 0o775);
    expect(refusalCode(() => attestBinary(binary))).toBe('ancestor_writable');
  });


  it('refuses a world-writable ancestor whatever its group', () => {
    const { dir, binary } = fixture();
    chmodSync(dir, 0o777);
    expect(refusalCode(() => attestBinary(binary))).toBe('ancestor_writable');
  });

  it('accepts a sticky world-writable ancestor', () => {
    const { dir, binary } = fixture();
    chmodSync(dir, 0o1777);
    expect(refusalCode(() => attestBinary(binary))).toBeUndefined();
  });

  it('verification of a binary whose path was removed reports binary_replaced', () => {
    const { binary } = fixture();
    const attestation = attestBinary(binary);
    rmSync(binary);
    expect(refusalCode(() => verifyAttestation(attestation))).toBe('binary_replaced');
  });
});

// Pure predicate with fabricated stats: the outcome does not depend on the host's group memberships.
describe('isWritableAncestor', () => {
  const uid = 1000;
  it('accepts a 0775 directory whose group is the user private group (gid == uid)', () => {
    expect(isWritableAncestor({ mode: 0o40775n, gid: BigInt(uid) }, uid)).toBe(false);
  });

  it('refuses a 0775 directory whose group is another group', () => {
    expect(isWritableAncestor({ mode: 0o40775n, gid: 50n }, uid)).toBe(true);
  });

  it('refuses a 0775 directory when the user id is unknown', () => {
    expect(isWritableAncestor({ mode: 0o40775n, gid: BigInt(uid) }, undefined)).toBe(true);
  });

  it('refuses a 0775 directory when the user is root, which has no private group', () => {
    expect(isWritableAncestor({ mode: 0o40775n, gid: 0n }, 0)).toBe(true);
  });

  it('refuses a world-writable directory whatever its group, and accepts it when sticky', () => {
    expect(isWritableAncestor({ mode: 0o40777n, gid: BigInt(uid) }, uid)).toBe(true);
    expect(isWritableAncestor({ mode: 0o41777n, gid: 50n }, uid)).toBe(false);
  });

  it('accepts a 0755 directory', () => {
    expect(isWritableAncestor({ mode: 0o40755n, gid: 50n }, uid)).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('worker binary attestation switch', () => {
  const previous = process.env.OMC_WORKER_BINARY_ATTEST;
  afterEach(() => {
    if (previous === undefined) delete process.env.OMC_WORKER_BINARY_ATTEST;
    else process.env.OMC_WORKER_BINARY_ATTEST = previous;
  });

  it('does nothing while the switch is off', () => {
    delete process.env.OMC_WORKER_BINARY_ATTEST;
    const { binary } = fixture();
    chmodSync(binary, 0o777);
    expect(attestWorkerBinary('codex', binary)).toBeUndefined();
    expect(() => assertWorkerBinaryAttested('codex', undefined)).not.toThrow();
  });

  it('wraps a refusal as worker_binary_attestation_failed with the agent and code', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    const { binary } = fixture();
    chmodSync(binary, 0o777);
    expect(() => attestWorkerBinary('codex', binary))
      .toThrow('worker_binary_attestation_failed:codex:file_writable_by_others');
  });

  it('requires a stored attestation for a spawn when the switch is on', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    expect(() => assertWorkerBinaryAttested('codex', undefined))
      .toThrow('worker_binary_attestation_failed:codex:attestation_missing');
  });

  it('refuses a spawn when the stored identity no longer matches', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    const { binary } = fixture();
    const attestation = attestWorkerBinary('codex', binary) as WorkerBinaryAttestation;
    writeFileSync(`${binary}.new`, '#!/bin/sh\nexit 1\n');
    chmodSync(`${binary}.new`, 0o755);
    renameSync(`${binary}.new`, binary);
    expect(() => assertWorkerBinaryAttested('codex', attestation))
      .toThrow('worker_binary_attestation_failed:codex:binary_replaced');
  });
});
