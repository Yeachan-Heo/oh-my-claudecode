import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, type BigIntStats } from 'fs';
import { tmpdir } from 'os';
import { join, sep } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertWorkerBinaryAttested,
  attestBinary,
  attestWorkerBinary,
  BinaryAttestationRefusedError,
} from '../binary-attestation.js';

// Another user owns the selected path: a fabricated owner keeps the refusal testable without root, on any host.
const otherUid = BigInt((process.getuid?.() ?? 0) + 4242);
const ownerOverride = vi.hoisted(() => ({ path: '', uid: 0n, mode: null as bigint | null }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const asOwner = (path: string, stat: BigIntStats): BigIntStats => {
    if (ownerOverride.path === '' || path !== ownerOverride.path) return stat;
    return Object.assign(
      Object.create(Object.getPrototypeOf(stat)) as BigIntStats,
      stat,
      {
        uid: ownerOverride.uid,
        ...(ownerOverride.mode === null ? {} : { mode: ownerOverride.mode }),
      },
    );
  };
  return {
    ...actual,
    statSync: (path: string, options: { bigint: true }) => asOwner(path, actual.statSync(path, options)),
    lstatSync: (path: string, options: { bigint: true }) => asOwner(path, actual.lstatSync(path, options)),
  };
});

const roots: string[] = [];

function fixture(): { root: string; dir: string; binary: string } {
  // A symlinked TMPDIR (macOS /var -> /private/var) would otherwise leave lexical paths against resolved ones.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-binary-attest-owner-')));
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
  ownerOverride.path = '';
  ownerOverride.uid = 0n;
  ownerOverride.mode = null;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('attestBinary owner refusals', () => {
  it('refuses a filesystem root owned by another user', () => {
    const { binary } = fixture();
    ownerOverride.path = sep;
    ownerOverride.uid = otherUid;
    expect(refusalCode(() => attestBinary(binary))).toBe('owner_untrusted');
  });

  it('refuses a non-sticky filesystem root another user can write', () => {
    const { binary } = fixture();
    ownerOverride.path = sep;
    ownerOverride.uid = 0n;
    ownerOverride.mode = 0o40777n;
    expect(refusalCode(() => attestBinary(binary))).toBe('ancestor_writable');
  });

  it('refuses an executable owned by neither root nor the current user', () => {
    const { binary } = fixture();
    ownerOverride.path = realpathSync(binary);
    ownerOverride.uid = otherUid;
    expect(refusalCode(() => attestBinary(binary))).toBe('owner_untrusted');
  });

  it('refuses a real ancestor directory owned by neither root nor the current user', () => {
    const { dir, binary } = fixture();
    ownerOverride.path = dir;
    ownerOverride.uid = otherUid;
    expect(refusalCode(() => attestBinary(binary))).toBe('owner_untrusted');
  });

  it('refuses a directory that holds a link of the path as written and is owned by another user', () => {
    const { root, binary } = fixture();
    const linkDir = join(root, 'links');
    mkdirSync(linkDir);
    chmodSync(linkDir, 0o755);
    const link = join(linkDir, 'codex');
    symlinkSync(binary, link);
    // `links` is not an ancestor of the target, so only the path as written sees it.
    ownerOverride.path = linkDir;
    ownerOverride.uid = otherUid;
    expect(refusalCode(() => attestBinary(link))).toBe('owner_untrusted');
  });

  it('refuses a link owned by another user even in a sticky directory', () => {
    const { binary } = fixture();
    const stickyDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-binary-attest-sticky-owner-')));
    roots.push(stickyDir);
    chmodSync(stickyDir, 0o1777);
    const link = join(stickyDir, 'codex');
    symlinkSync(binary, link);
    // The sticky bit keeps other users from removing the entry, but its owner can still replace it.
    ownerOverride.path = link;
    ownerOverride.uid = otherUid;
    expect(refusalCode(() => attestBinary(link))).toBe('owner_untrusted');
  });

  it('attests the same fixture when no owner is overridden', () => {
    const { binary } = fixture();
    const attestation = attestBinary(binary);
    expect(attestation.status).toBe('attested');
    expect(otherUid).not.toBe(0n);
  });
});

describe.skipIf(process.platform === 'win32')('attestation verification after an owner change', () => {
  const previous = process.env.OMC_WORKER_BINARY_ATTEST;
  afterEach(() => {
    if (previous === undefined) delete process.env.OMC_WORKER_BINARY_ATTEST;
    else process.env.OMC_WORKER_BINARY_ATTEST = previous;
  });

  it('refuses a spawn when the filesystem root became writable after preflight', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    const { binary } = fixture();
    const attestation = attestWorkerBinary('codex', binary);
    ownerOverride.path = sep;
    ownerOverride.uid = 0n;
    ownerOverride.mode = 0o40777n;
    expect(() => assertWorkerBinaryAttested('codex', attestation))
      .toThrow('worker_binary_attestation_failed:codex:ancestor_writable');
  });

  it('refuses a spawn when the binary owner changed after preflight', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    const { binary } = fixture();
    const attestation = attestWorkerBinary('codex', binary);
    ownerOverride.path = realpathSync(binary);
    ownerOverride.uid = otherUid;
    expect(() => assertWorkerBinaryAttested('codex', attestation))
      .toThrow('worker_binary_attestation_failed:codex:owner_untrusted');
  });

  it('refuses a spawn when an ancestor owner changed after preflight', () => {
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    const { dir, binary } = fixture();
    const attestation = attestWorkerBinary('codex', binary);
    ownerOverride.path = dir;
    ownerOverride.uid = otherUid;
    expect(() => assertWorkerBinaryAttested('codex', attestation))
      .toThrow('worker_binary_attestation_failed:codex:owner_untrusted');
  });
});
