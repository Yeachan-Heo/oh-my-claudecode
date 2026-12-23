import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { buildVmmInvocation, manifestSha256, manifestText, parseManifest, parseVmConfig, roundDeadlineMs, ROUND_MARGIN_SEC, type InputManifest } from '../plan.js';

const manifest = (): InputManifest => ({
  schemaVersion: 'verify-pr-input-v1',
  runId: 'pr7-verify-20261219-001234',
  repository: 'octo/repo',
  pr: 7,
  baseOid: 'a'.repeat(40),
  headOid: 'b'.repeat(40),
  bundleSha256: 'c'.repeat(64),
  bundleBytes: 1024,
  entropyHex: 'd'.repeat(64),
  timeoutSec: 600,
});

const config = (extra: Record<string, unknown> = {}) => JSON.stringify({
  vmm: 'firecracker',
  kernel: '/opt/vm/vmlinux',
  rootfs: '/opt/vm/rootfs.ext4',
  ...extra,
});

describe('verify-pr-input-v1 manifest', () => {
  it('accepts the manifest with every field typed as the schema requires', () => {
    expect(parseManifest(manifest())).toEqual(manifest());
  });

  it('refuses an unknown field such as a model proxy block', () => {
    expect(() => parseManifest({ ...manifest(), modelProxy: null })).toThrow(/unknown field modelProxy/);
  });

  it('refuses a short OID, a non-hex entropy and a zero bundle size', () => {
    expect(() => parseManifest({ ...manifest(), headOid: 'b'.repeat(39) })).toThrow(/headOid/);
    expect(() => parseManifest({ ...manifest(), entropyHex: 'z'.repeat(64) })).toThrow(/entropyHex/);
    expect(() => parseManifest({ ...manifest(), bundleBytes: 0 })).toThrow(/bundleBytes/);
  });

  it('refuses a boolean where the PR number must be an integer', () => {
    expect(() => parseManifest({ ...manifest(), pr: true })).toThrow(/pr/);
  });

  it('refuses a missing per-run timeout and one above the guest limit', () => {
    expect(() => parseManifest({ ...manifest(), timeoutSec: undefined })).toThrow(/timeoutSec/);
    expect(() => parseManifest({ ...manifest(), timeoutSec: 3601 })).toThrow(/timeoutSec/);
  });

  it('hashes the canonical text: sorted keys, no spaces', () => {
    expect(manifestText(manifest()).startsWith('{"baseOid":')).toBe(true);
    expect(manifestText(manifest())).not.toContain(' ');
    expect(manifestSha256(manifest())).toBe(createHash('sha256').update(manifestText(manifest())).digest('hex'));
  });

  it('changes the digest when the fixed entropy changes', () => {
    expect(manifestSha256({ ...manifest(), entropyHex: 'e'.repeat(64) })).not.toBe(manifestSha256(manifest()));
  });
});

describe('verify-pr VM run config', () => {
  it('refuses the old trustedInputDigest field and names its replacement', () => {
    expect(() => parseVmConfig(config({ trustedInputDigest: 'e'.repeat(64) }))).toThrow(/manifestSha256/);
  });

  it('accepts a fixed entropyHex and a manifest digest pin', () => {
    const parsed = parseVmConfig(config({ entropyHex: 'a'.repeat(64), manifestSha256: 'b'.repeat(64) }));
    expect(parsed).toMatchObject({ entropyHex: 'a'.repeat(64), manifestSha256: 'b'.repeat(64), guestCid: 3, timeoutSec: 600 });
  });

  it('refuses an unknown key, a malformed entropy and a budget above 512 MiB', () => {
    expect(() => parseVmConfig(config({ networkInterface: 'eth0' }))).toThrow(/unknown key networkInterface/);
    expect(() => parseVmConfig(config({ entropyHex: 'AA' }))).toThrow(/entropyHex/);
    expect(() => parseVmConfig(config({ maxBundleBytes: 600 * 1024 * 1024 }))).toThrow(/maxBundleBytes/);
  });

  it('refuses a per-run timeout above the guest limit', () => {
    expect(() => parseVmConfig(config({ timeoutSec: 3601 }))).toThrow(/timeoutSec/);
  });

  it('refuses a relative kernel path', () => {
    expect(() => parseVmConfig(config({ kernel: 'vmlinux' }))).toThrow(/kernel/);
  });

  it('refuses vfkit, whose argv gave no root device and so could not boot the image', () => {
    expect(() => parseVmConfig(config({ vmm: 'vfkit' }))).toThrow(/vmm must be one of firecracker/);
  });
});

describe('verify-pr VM round deadline', () => {
  it('is two per-run limits plus the margin, so head and base can each run to their limit', () => {
    expect(roundDeadlineMs(600)).toBe((2 * 600 + ROUND_MARGIN_SEC) * 1000);
  });
});

describe('verify-pr VMM invocation', () => {
  it('firecracker boots from a config file with a vsock device and no network interface', () => {
    const parsed = parseVmConfig(config({ vcpus: 2, memMiB: 512 }));
    const invocation = buildVmmInvocation(parsed, { socketBase: '/tmp/omc-vm-x/vsock', configPath: '/tmp/omc-vm-x/vm.json' });
    expect(invocation.args).toEqual(['--no-api', '--config-file', '/tmp/omc-vm-x/vm.json']);
    const body = JSON.parse(invocation.configText) as Record<string, unknown>;
    expect(body.vsock).toEqual({ guest_cid: 3, uds_path: '/tmp/omc-vm-x/vsock' });
    expect(body).not.toHaveProperty('network-interfaces');
    expect(body).not.toHaveProperty('shared_directories');
  });

  it('refuses a binary key: the VMM is looked up on the absolute PATH only', () => {
    expect(() => parseVmConfig(config({ binary: '/opt/vm/firecracker' }))).toThrow(/unknown key binary/);
  });
});
