/**
 * Plan of a VM round for verify-pr: the input manifest (`verify-pr-input-v1`), the run config, and the VMM
 * invocation. The VMM gets only PATH in its environment, one block device, and two vsock ports; it has no network
 * interface and no shared directory. The guest asks for its inputs over the input port and returns its logs over
 * the output port. The guest contract and its limits follow qwen-code's `docs/design/2026-11-25-verify-pr-round-input-hardening.md`
 * (Apache-2.0); the code is written for this repository.
 */
import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { canonical, sha256Hex } from '../check.js';

export const INPUT_SCHEMA = 'verify-pr-input-v1';
export const OUTPUT_SCHEMA = 'verify-pr-output-v1';
/** Guest ceiling for the bundle; a caller budget above it is refused, never raised. */
export const MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_SCENARIO_BYTES = 1024 * 1024;
export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Ceiling for the per-run limit: the manifest and the run config both refuse more. */
export const MAX_TIMEOUT_SEC = 3600;
/** Added to twice the per-run limit: the round deadline also covers boot, the bundle transfer and the two checkouts. */
export const ROUND_MARGIN_SEC = 300;
/** A channel transfer that makes no progress for this long is closed on both sides. */
export const CHANNEL_IDLE_MS = 60_000;
/** Vsock ports the guest connects to on the host (CID 2). The guest image must use the same numbers. */
export const INPUT_PORT = 5000;
export const OUTPUT_PORT = 5001;
/** Firecracker only. vfkit was removed: its argv had no root device and no initrd, so the image could not boot. */
export const VM_KINDS = ['firecracker'] as const;
export type VmKind = (typeof VM_KINDS)[number];

export interface InputManifest {
  schemaVersion: typeof INPUT_SCHEMA;
  runId: string;
  repository: string;
  pr: number;
  baseOid: string;
  headOid: string;
  bundleSha256: string;
  bundleBytes: number;
  entropyHex: string;
  /** Per-run limit in seconds; the guest enforces it on head and on base separately. */
  timeoutSec: number;
}

const MANIFEST_KEYS = ['baseOid', 'bundleBytes', 'bundleSha256', 'entropyHex', 'headOid', 'pr', 'repository', 'runId', 'schemaVersion', 'timeoutSec'];
const SHA40 = /^[0-9a-f]{40}$/;
const SHA64 = /^[0-9a-f]{64}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RUN_ID = /^[A-Za-z0-9._-]{1,128}$/;

function positiveSafeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`manifest ${name} must be a positive integer`);
  }
  return value;
}

/** A string that must match `pattern`; `label` names the field in the error. */
function matchField(value: unknown, label: string, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`${label} has the wrong format`);
  return value;
}

/** Strict parse of the manifest: unknown and missing fields are refused, every field is typed. */
export function parseManifest(value: unknown): InputManifest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('manifest must be a JSON object');
  const fields = value as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (!MANIFEST_KEYS.includes(key)) throw new Error(`manifest has an unknown field ${key}`);
  }
  for (const key of MANIFEST_KEYS) {
    if (!(key in fields)) throw new Error(`manifest is missing ${key}`);
  }
  if (fields.schemaVersion !== INPUT_SCHEMA) throw new Error(`manifest schemaVersion must be ${INPUT_SCHEMA}`);
  const bundleBytes = positiveSafeInt(fields.bundleBytes, 'bundleBytes');
  if (bundleBytes > MAX_BUNDLE_BYTES) throw new Error(`manifest bundleBytes exceeds the ${MAX_BUNDLE_BYTES}-byte guest limit`);
  const timeoutSec = positiveSafeInt(fields.timeoutSec, 'timeoutSec');
  if (timeoutSec > MAX_TIMEOUT_SEC) throw new Error(`manifest timeoutSec exceeds the ${MAX_TIMEOUT_SEC}-second limit`);
  return {
    schemaVersion: INPUT_SCHEMA,
    runId: matchField(fields.runId, 'manifest runId', RUN_ID),
    repository: matchField(fields.repository, 'manifest repository', REPOSITORY),
    pr: positiveSafeInt(fields.pr, 'pr'),
    baseOid: matchField(fields.baseOid, 'manifest baseOid', SHA40),
    headOid: matchField(fields.headOid, 'manifest headOid', SHA40),
    bundleSha256: matchField(fields.bundleSha256, 'manifest bundleSha256', SHA64),
    bundleBytes,
    entropyHex: matchField(fields.entropyHex, 'manifest entropyHex', SHA64),
    timeoutSec,
  };
}

/** The manifest bytes the host sends and the digest it pins: canonical JSON, so key order cannot change the digest. */
export function manifestText(manifest: InputManifest): string {
  return canonical(manifest);
}

export function manifestSha256(manifest: InputManifest): string {
  return sha256Hex(manifestText(manifest));
}

/** Fresh entropy for a round that does not pin its own. */
export function newEntropyHex(): string {
  return randomBytes(32).toString('hex');
}

/** The deadline of a whole round: head and base can each run to their limit, and boot and transfer take the margin. */
export function roundDeadlineMs(timeoutSec: number): number {
  return (2 * timeoutSec + ROUND_MARGIN_SEC) * 1000;
}

export interface VmConfig {
  vmm: VmKind;
  /** VMM executable; absolute path. Without it the runner looks the VMM name up on the host PATH. */
  binary?: string;
  kernel: string;
  rootfs: string;
  vcpus: number;
  memMiB: number;
  guestCid: number;
  /** Per-run limit in seconds, for head and for base alike. The round deadline is roundDeadlineMs(timeoutSec). */
  timeoutSec: number;
  maxBundleBytes: number;
  /** Fixed entropy for the manifest; a round without it draws 32 random bytes. */
  entropyHex?: string;
  /** Expected SHA-256 of the canonical manifest; a mismatch refuses the round before the VMM starts. */
  manifestSha256?: string;
}

const CONFIG_KEYS = ['binary', 'entropyHex', 'guestCid', 'kernel', 'manifestSha256', 'maxBundleBytes', 'memMiB', 'rootfs', 'timeoutSec', 'vcpus', 'vmm'];

function intField(fields: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = fields[key] ?? fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`VM config ${key} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function pathField(fields: Record<string, unknown>, key: string): string {
  const value = fields[key];
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`VM config ${key} must be an absolute path`);
  return value;
}

/** Parses the run config given with `--config`. The old `trustedInputDigest` key is refused; the pin is `manifestSha256`. */
export function parseVmConfig(text: string): VmConfig {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('VM config is not valid JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('VM config must be a JSON object');
  const fields = value as Record<string, unknown>;
  if ('trustedInputDigest' in fields) throw new Error('VM config trustedInputDigest was replaced by manifestSha256; pin the manifest digest there');
  for (const key of Object.keys(fields)) {
    if (!CONFIG_KEYS.includes(key)) throw new Error(`VM config has an unknown key ${key}`);
  }
  if (!VM_KINDS.includes(fields.vmm as VmKind)) throw new Error(`VM config vmm must be one of ${VM_KINDS.join(', ')}`);
  if (fields.binary !== undefined && (typeof fields.binary !== 'string' || !isAbsolute(fields.binary))) {
    throw new Error('VM config binary must be an absolute path');
  }
  if (fields.entropyHex !== undefined) matchField(fields.entropyHex, 'VM config entropyHex', SHA64);
  if (fields.manifestSha256 !== undefined) matchField(fields.manifestSha256, 'VM config manifestSha256', SHA64);
  return {
    vmm: fields.vmm as VmKind,
    binary: fields.binary as string | undefined,
    kernel: pathField(fields, 'kernel'),
    rootfs: pathField(fields, 'rootfs'),
    vcpus: intField(fields, 'vcpus', 2, 1, 64),
    memMiB: intField(fields, 'memMiB', 1024, 128, 65536),
    guestCid: intField(fields, 'guestCid', 3, 3, 4294967295),
    timeoutSec: intField(fields, 'timeoutSec', 600, 1, MAX_TIMEOUT_SEC),
    maxBundleBytes: intField(fields, 'maxBundleBytes', MAX_BUNDLE_BYTES, 1, MAX_BUNDLE_BYTES),
    entropyHex: fields.entropyHex as string | undefined,
    manifestSha256: fields.manifestSha256 as string | undefined,
  };
}

export interface VmLayout {
  /** Host-side base path. The guest's connection to port P reaches the host at `${socketBase}_${P}` (Firecracker's naming). */
  socketBase: string;
  /** Where the Firecracker config file is written. */
  configPath: string;
}

export interface VmmInvocation {
  args: string[];
  /** The Firecracker config file body the runner writes before launch. */
  configText: string;
}

/** The Firecracker command line and its config file. No network interface and no shared directory is declared. */
export function buildVmmInvocation(config: VmConfig, layout: VmLayout): VmmInvocation {
  const body = {
    'boot-source': { kernel_image_path: config.kernel, boot_args: 'console=ttyS0 reboot=k panic=1 pci=off' },
    drives: [{ drive_id: 'rootfs', path_on_host: config.rootfs, is_root_device: true, is_read_only: true }],
    'machine-config': { vcpu_count: config.vcpus, mem_size_mib: config.memMiB },
    vsock: { guest_cid: config.guestCid, uds_path: layout.socketBase },
  };
  return { args: ['--no-api', '--config-file', layout.configPath], configText: `${JSON.stringify(body, null, 2)}\n` };
}
