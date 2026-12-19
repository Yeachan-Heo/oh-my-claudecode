import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, chownSync, mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  assertWorkerBinaryAttested,
  attestBinary,
  attestWorkerBinary,
  BinaryAttestationRefusedError,
  verifyAttestation,
  type WorkerBinaryAttestation,
} from '../binary-attestation.js';

const roots: string[] = [];

// The user's private group is the group whose gid is the user's uid (the layout `useradd -U` makes); root has none.
const ownUid = process.getuid?.();
const isRootOrUnknown = ownUid === undefined || ownUid === 0;
const canChownToPrivateGroup = !isRootOrUnknown && (process.getgroups?.() ?? []).includes(ownUid);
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

  it.skipIf(canChownToSharedGroup === undefined)('refuses a 0775 ancestor owned by the user whose group is not the user private group', () => {
    const { dir, binary } = fixture();
    chownSync(dir, -1, canChownToSharedGroup as number);
    chmodSync(dir, 0o775);
    expect(refusalCode(() => attestBinary(binary))).toBe('ancestor_writable');
  });

  it.skipIf(!canChownToPrivateGroup)('accepts a 0775 ancestor owned by the user whose group is the user private group', () => {
    const { dir, binary } = fixture();
    chownSync(dir, -1, ownUid as number);
    chmodSync(dir, 0o775);
    expect(refusalCode(() => attestBinary(binary))).toBeUndefined();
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
