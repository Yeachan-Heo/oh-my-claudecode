import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, chownSync, linkSync, mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  assertWorkerBinaryAttested,
  attestBinary,
  attestWorkerBinary,
  BinaryAttestationRefusedError,
  isWorkerBinaryAttestation,
  isWritableAncestor,
  SYMLINK_HOP_LIMIT,
  verifyAttestation,
  type WorkerBinaryAttestation,
} from '../binary-attestation.js';

const roots: string[] = [];

// The user's private group is the group whose gid is the user's uid (the layout `useradd -U` makes); root has none.
const ownUid = process.getuid?.();
// A group the user belongs to that is not the user's private group, when there is one.
const canChownToSharedGroup = (process.getgroups?.() ?? []).find((gid) => gid !== ownUid);

function fixture(): { root: string; dir: string; binary: string } {
  // A symlinked TMPDIR (macOS /var -> /private/var) would otherwise leave lexical paths against a resolved binary.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-binary-attest-')));
  roots.push(root);
  const dir = join(root, 'bin');
  mkdirSync(dir);
  const binary = join(dir, 'codex');
  writeFileSync(binary, '#!/bin/sh\nexit 0\n');
  chmodSync(binary, 0o755);
  chmodSync(dir, 0o755);
  chmodSync(root, 0o755);
  return { root, dir, binary };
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
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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

  it('follows a relative leaf link', () => {
    const { dir, binary } = fixture();
    const link = join(dir, 'relative');
    symlinkSync('codex', link);
    const attestation = attestBinary(link);
    expect(attestation.status === 'attested' && attestation.realpath).toBe(binary);
    expect(verifyAttestation(attestation)).toBeUndefined();
  });

  it('follows a relative link that climbs with .. to the binary', () => {
    const { root, binary } = fixture();
    const nested = join(root, 'nested');
    mkdirSync(nested);
    const link = join(nested, 'codex');
    symlinkSync('../bin/codex', link);
    const attestation = attestBinary(link);
    expect(attestation.status === 'attested' && attestation.realpath).toBe(binary);
  });

  it('refuses a writable directory reached through a relative hop', () => {
    const { root, binary } = fixture();
    const open = join(root, 'open');
    mkdirSync(open);
    symlinkSync(binary, join(open, 'hop'));
    const linkDir = join(root, 'relative-links');
    mkdirSync(linkDir);
    const link = join(linkDir, 'codex');
    symlinkSync('../open/hop', link);
    chmodSync(open, 0o777);
    expect(refusalCode(() => attestBinary(link))).toBe('ancestor_writable');
  });

  it('refuses a symlink that sits in a directory another user can write', () => {
    const { binary } = fixture();
    const openDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-binary-attest-open-')));
    roots.push(openDir);
    const link = join(openDir, 'codex');
    symlinkSync(binary, link);
    chmodSync(openDir, 0o777);
    // The target is trusted, but whoever can write the directory of the link can retarget it after the check.
    expect(refusalCode(() => attestBinary(link))).toBe('ancestor_writable');
  });

  it('records the directory of a symlink and accepts it when sticky', () => {
    const { binary } = fixture();
    const openDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-binary-attest-sticky-')));
    roots.push(openDir);
    const link = join(openDir, 'codex');
    symlinkSync(binary, link);
    chmodSync(openDir, 0o1777);
    const attestation = attestBinary(link);
    expect(attestation.status === 'attested' && attestation.realpath).toBe(binary);
    if (attestation.status !== 'attested') return;
    expect(attestation.chain.some((entry) => entry.path === openDir)).toBe(true);
    expect(verifyAttestation(attestation)).toBeUndefined();
  });

  it('refuses a directory reached at an intermediate link that another user can write', () => {
    const { root, binary } = fixture();
    const shared = realpathSync(mkdtempSync(join(tmpdir(), 'omc-binary-attest-shared-')));
    roots.push(shared);
    const hop = join(shared, 'hop');
    symlinkSync(binary, hop);
    const linkDir = join(root, 'links');
    mkdirSync(linkDir);
    chmodSync(linkDir, 0o755);
    const link = join(linkDir, 'codex');
    // link -> shared/hop -> binary: `shared` is neither the written path's parent nor the target's ancestor.
    symlinkSync(hop, link);
    chmodSync(shared, 0o777);
    expect(refusalCode(() => attestBinary(link))).toBe('ancestor_writable');
  });

  it('accepts a chain of SYMLINK_HOP_LIMIT links and refuses one link more', () => {
    const { root, binary } = fixture();
    const linksDir = join(root, 'links');
    mkdirSync(linksDir);
    chmodSync(linksDir, 0o755);
    const links: string[] = [];
    let target = binary;
    for (let hop = 1; hop <= SYMLINK_HOP_LIMIT + 1; hop += 1) {
      const link = join(linksDir, `hop-${hop}`);
      symlinkSync(target, link);
      links.push(link);
      target = link;
    }
    // links[i] reaches the binary through i + 1 links.
    expect(refusalCode(() => attestBinary(links[SYMLINK_HOP_LIMIT - 1]!))).toBeUndefined();
    expect(refusalCode(() => attestBinary(links[SYMLINK_HOP_LIMIT]!))).toBe('symlink_limit');
  });

  it('refuses a cycle of links instead of following it', () => {
    const { root } = fixture();
    const self = join(root, 'self');
    symlinkSync(self, self);
    expect(refusalCode(() => attestBinary(self))).toBe('symlink_limit');

    const loopA = join(root, 'loop-a');
    const loopB = join(root, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    expect(refusalCode(() => attestBinary(loopB))).toBe('symlink_limit');
  });

  it('reports binary_replaced when only a link of the path is replaced', () => {
    const { dir, binary } = fixture();
    const link = join(dir, 'codex-link');
    symlinkSync(binary, link);
    const attestation = attestBinary(link);
    // A second link to the same target lives while the first does, so the rename cannot reuse its inode:
    // the executable and every directory keep their identity and only the link of the path is new.
    const replacement = join(dir, 'codex-link-replacement');
    symlinkSync(binary, replacement);
    renameSync(replacement, link);
    expect(refusalCode(() => verifyAttestation(attestation))).toBe('binary_replaced');
  });

  it('reports binary_replaced when only an ancestor directory is replaced', () => {
    const { dir, binary } = fixture();
    const attestation = attestBinary(binary);
    // The executable keeps its identity (same inode through a hard link); only the directory above it is new.
    renameSync(dir, `${dir}.old`);
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    linkSync(join(`${dir}.old`, 'codex'), binary);
    expect(refusalCode(() => verifyAttestation(attestation))).toBe('binary_replaced');
  });

  it('reports binary_replaced when a new file is renamed onto the same path', () => {
    const { binary } = fixture();
    const attestation = attestBinary(binary);
    writeFileSync(`${binary}.new`, '#!/bin/sh\nexit 1\n');
    chmodSync(`${binary}.new`, 0o755);
    renameSync(`${binary}.new`, binary);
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

  it('reports binary_replaced when the same file is rewritten in place with the same size', () => {
    const { binary } = fixture();
    const attestation = attestBinary(binary);
    if (attestation.status !== 'attested') throw new Error('expected an attested fixture');
    writeFileSync(binary, '#!/bin/sh\nexit 1\n');
    // Move the time inside the recorded millisecond: only nanosecond precision sees this rewrite.
    const storedNs = BigInt(attestation.mtimeNs);
    const nudgeNs = storedNs % 1_000_000n < 500_000n ? 400_000n : -400_000n;
    const seconds = Number(storedNs + nudgeNs) / 1e9;
    utimesSync(binary, seconds, seconds);
    expect(statSync(binary, { bigint: true }).mtimeMs).toBe(storedNs / 1_000_000n);
    expect(refusalCode(() => verifyAttestation(attestation))).toBe('binary_replaced');
  });

  it('reports binary_replaced when the same file grows in place', () => {
    const { binary } = fixture();
    const attestation = attestBinary(binary);
    writeFileSync(binary, '#!/bin/sh\nexit 0\n#\n');
    expect(refusalCode(() => verifyAttestation(attestation))).toBe('binary_replaced');
  });

  it('refuses a file writable by others', () => {
    const { binary } = fixture();
    chmodSync(binary, 0o777);
    expect(refusalCode(() => attestBinary(binary))).toBe('file_writable_by_others');
  });

  it('refuses an executable writable by its group only', () => {
    const { binary } = fixture();
    chmodSync(binary, 0o775);
    expect(refusalCode(() => attestBinary(binary))).toBe('file_writable_by_others');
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

  it('validates stored attestation payloads', () => {
    expect(isWorkerBinaryAttestation({ status: 'skipped_platform' })).toBe(true);
    expect(isWorkerBinaryAttestation({ status: 'attested', path: '/x', realpath: '/x', dev: '1', ino: '2', uid: 1,
      mode: 493, size: '3', mtimeNs: '4', chain: [{ path: '/', dev: '1', ino: '2' }] })).toBe(true);
    expect(isWorkerBinaryAttestation({ status: 'attested', path: '/x' })).toBe(false);
    expect(isWorkerBinaryAttestation({ status: 'attested', path: '/x', realpath: '/x', dev: '1', ino: '2', uid: 1,
      mode: 493, size: '3', mtimeNs: '4', chain: [{ path: '/', dev: 1, ino: '2' }] })).toBe(false);
    expect(isWorkerBinaryAttestation(null)).toBe(false);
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

describe('Windows attestation skip', () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const previousSwitch = process.env.OMC_WORKER_BINARY_ATTEST;
  afterEach(() => {
    Object.defineProperty(process, 'platform', platformDescriptor);
    if (previousSwitch === undefined) delete process.env.OMC_WORKER_BINARY_ATTEST;
    else process.env.OMC_WORKER_BINARY_ATTEST = previousSwitch;
  });
  const asWindows = (): void => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  };

  it('attests nothing on Windows and verifies a skipped attestation without reading the path', () => {
    asWindows();
    const attestation = attestBinary(join(tmpdir(), 'omc-missing', 'codex.exe'));
    expect(attestation).toEqual({ status: 'skipped_platform' });
    expect(() => verifyAttestation(attestation)).not.toThrow();
  });

  it('records and accepts a skipped attestation with the switch enabled', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    asWindows();
    const attestation = attestWorkerBinary('codex', join(tmpdir(), 'omc-missing', 'codex.exe'));
    expect(attestation).toEqual({ status: 'skipped_platform' });
    expect(() => assertWorkerBinaryAttested('codex', attestation)).not.toThrow();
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

  it('propagates a native filesystem error when the binary vanished before attestation', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    const { binary } = fixture();
    rmSync(binary);
    // Not a refusal: the attester could not read the path at all, so the platform error is the one to report.
    let thrown: unknown;
    try {
      attestWorkerBinary('codex', binary);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/ENOENT/);
  });

  it('requires a stored attestation for a spawn when the switch is on', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    expect(() => assertWorkerBinaryAttested('codex', undefined))
      .toThrow('worker_binary_attestation_failed:codex:attestation_missing');
  });

  it('refuses a spawn when the binary became group-writable after preflight', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    const { binary } = fixture();
    const attestation = attestWorkerBinary('codex', binary);
    chmodSync(binary, 0o775);
    expect(() => assertWorkerBinaryAttested('codex', attestation))
      .toThrow('worker_binary_attestation_failed:codex:file_writable_by_others');
  });

  it('refuses a spawn when the binary became writable by others after preflight', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    const { binary } = fixture();
    const attestation = attestWorkerBinary('codex', binary);
    chmodSync(binary, 0o777);
    expect(() => assertWorkerBinaryAttested('codex', attestation))
      .toThrow('worker_binary_attestation_failed:codex:file_writable_by_others');
  });

  it('refuses a spawn when a directory above the binary became writable after preflight', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    const { dir, binary } = fixture();
    const attestation = attestWorkerBinary('codex', binary);
    chmodSync(dir, 0o777);
    expect(() => assertWorkerBinaryAttested('codex', attestation))
      .toThrow('worker_binary_attestation_failed:codex:ancestor_writable');
  });

  it('accepts a spawn when the switch is on and the binary is unchanged', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    const { binary } = fixture();
    const attestation = attestWorkerBinary('codex', binary);
    expect(attestation?.status).toBe('attested');
    expect(() => assertWorkerBinaryAttested('codex', attestation)).not.toThrow();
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
