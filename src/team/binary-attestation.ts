import { lstatSync, readlinkSync, statSync, type BigIntStats } from 'fs';
import { dirname, isAbsolute, resolve, sep } from 'path';

/**
 * Identity attestation for a resolved worker CLI binary.
 *
 * Path checks in model-contract.ts only prove where a binary was found. This
 * module records what the file is (dev:ino, size, mtime), which directories and
 * links the launch path passes through, and who can change each of them, then
 * re-checks that identity before each worker spawn. Gated by
 * OMC_WORKER_BINARY_ATTEST=1.
 */

export type BinaryAttestationRefusal =
  | 'owner_untrusted'
  | 'file_writable_by_others'
  | 'ancestor_writable'
  | 'symlink_limit';

export type BinaryAttestationCode =
  | BinaryAttestationRefusal
  | 'binary_replaced'
  | 'attestation_missing';

export interface BinaryAttestationChainEntry {
  path: string;
  dev: string;
  ino: string;
}

export interface AttestedBinary {
  status: 'attested';
  path: string;
  realpath: string;
  dev: string;
  ino: string;
  uid: number;
  mode: number;
  size: string;
  mtimeNs: string;
  chain: BinaryAttestationChainEntry[];
}

export type WorkerBinaryAttestation = AttestedBinary | { status: 'skipped_platform' };

export class BinaryAttestationRefusedError extends Error {
  constructor(readonly code: BinaryAttestationCode) {
    super(code);
    this.name = 'BinaryAttestationRefusedError';
  }
}

function refuse(code: BinaryAttestationCode): never {
  throw new BinaryAttestationRefusedError(code);
}

function assertTrustedOwner(uid: bigint): void {
  const current = process.getuid?.();
  if (uid !== 0n && (current === undefined || uid !== BigInt(current))) {
    refuse('owner_untrusted');
  }
}

/**
 * The user's private group is the group whose gid is the user's uid (the layout `useradd -U` makes). Root has none.
 */
function isUserPrivateGroup(gid: bigint, uid: number | undefined): boolean {
  return uid !== undefined && uid !== 0 && gid === BigInt(uid);
}

/**
 * Whether a directory above the binary can be changed by someone else: writable by others, or writable by its group
 * when that group is not the user's private group. A sticky directory is never refused.
 */
export function isWritableAncestor(stat: Pick<BigIntStats, 'mode' | 'gid'>, uid: number | undefined): boolean {
  if ((stat.mode & 0o1000n) !== 0n) return false;
  if ((stat.mode & 0o002n) !== 0n) return true;
  return (stat.mode & 0o020n) !== 0n && !isUserPrivateGroup(stat.gid, uid);
}

/** The kernel's own limit (Linux MAXSYMLINKS); a longer chain is refused instead of followed. */
export const SYMLINK_HOP_LIMIT = 40;

/**
 * Resolve `launchPath` one component at a time and check everything the resolution passes through. A real directory
 * must be owned by root or the current user, and unless it is sticky it must not be writable by others, nor by its
 * group unless that group is the user's private group (see isUserPrivateGroup). A symlink must be owned by root or the
 * current user: its owner can replace it even in a sticky directory. Each directory and link is recorded in the chain,
 * so verification sees a replaced one. A chain longer than SYMLINK_HOP_LIMIT is refused.
 */
function resolveAttestedPath(launchPath: string): {
  realpath: string;
  chain: BinaryAttestationChainEntry[];
} {
  const chain: BinaryAttestationChainEntry[] = [];
  const recorded = new Set<string>();
  const record = (path: string, stat: BigIntStats): void => {
    if (recorded.has(path)) return;
    recorded.add(path);
    chain.push({ path, dev: stat.dev.toString(), ino: stat.ino.toString() });
  };
  const uid = process.getuid?.();
  // The root is the first directory of every absolute path: check and record it like the ones the walk reaches.
  const root = lstatSync(sep, { bigint: true });
  assertTrustedOwner(root.uid);
  if (isWritableAncestor(root, uid)) refuse('ancestor_writable');
  record(sep, root);
  const absolute = isAbsolute(launchPath) ? launchPath : resolve(launchPath);
  const queue = absolute.split(sep).filter((part) => part !== '' && part !== '.');
  let current: string = sep;
  let hops = 0;

  while (queue.length > 0) {
    const part = queue.shift()!;
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    const next = current === sep ? `${sep}${part}` : `${current}${sep}${part}`;
    const stat = lstatSync(next, { bigint: true });
    if (stat.isSymbolicLink()) {
      assertTrustedOwner(stat.uid);
      record(next, stat);
      hops += 1;
      if (hops > SYMLINK_HOP_LIMIT) refuse('symlink_limit');
      const target = readlinkSync(next);
      if (isAbsolute(target)) current = sep;
      queue.unshift(...target.split(sep).filter((segment) => segment !== '' && segment !== '.'));
      continue;
    }
    // The last component is the binary itself: its own identity is checked by the caller.
    if (queue.length > 0) {
      assertTrustedOwner(stat.uid);
      if (isWritableAncestor(stat, uid)) refuse('ancestor_writable');
      record(next, stat);
    }
    current = next;
  }

  return { realpath: current, chain };
}

/**
 * Attest the binary at `binaryPath`. A symlink to an npm package is allowed. The binary itself must not be writable by
 * group or others, and every directory and symlink of the launch path must pass the checks of resolveAttestedPath: a
 * writer of a directory that holds a link, or a foreign owner of the link, could retarget it after the check and the
 * spawn would start an unchecked executable. Throws BinaryAttestationRefusedError with the refusal code.
 */
export function attestBinary(binaryPath: string): WorkerBinaryAttestation {
  if (process.platform === 'win32') return { status: 'skipped_platform' };

  const { realpath, chain } = resolveAttestedPath(binaryPath);
  const file = statSync(realpath, { bigint: true });
  assertTrustedOwner(file.uid);
  if ((file.mode & 0o022n) !== 0n) refuse('file_writable_by_others');

  return {
    status: 'attested',
    path: binaryPath,
    realpath,
    dev: file.dev.toString(),
    ino: file.ino.toString(),
    uid: Number(file.uid),
    mode: Number(file.mode & 0o7777n),
    size: file.size.toString(),
    mtimeNs: file.mtimeNs.toString(),
    chain,
  };
}

/**
 * Re-attest the same path and compare with the stored identity. A refusal
 * found now is reported with its own code; any other mismatch or a vanished
 * file is `binary_replaced`.
 */
export function verifyAttestation(attestation: WorkerBinaryAttestation): void {
  if (attestation.status === 'skipped_platform') return;

  let fresh: WorkerBinaryAttestation;
  try {
    fresh = attestBinary(attestation.path);
  } catch (error) {
    if (error instanceof BinaryAttestationRefusedError) throw error;
    refuse('binary_replaced');
  }
  if (fresh.status === 'skipped_platform') refuse('binary_replaced');

  const sameChain =
    fresh.chain.length === attestation.chain.length &&
    fresh.chain.every((entry, i) => {
      const stored = attestation.chain[i]!;
      return entry.path === stored.path && entry.dev === stored.dev && entry.ino === stored.ino;
    });
  if (
    fresh.realpath !== attestation.realpath ||
    fresh.dev !== attestation.dev ||
    fresh.ino !== attestation.ino ||
    fresh.uid !== attestation.uid ||
    fresh.mode !== attestation.mode ||
    fresh.size !== attestation.size ||
    fresh.mtimeNs !== attestation.mtimeNs ||
    !sameChain
  ) {
    refuse('binary_replaced');
  }
}

/**
 * Validate a persisted attestation. Hand-written on purpose: the plugin and hook dist is loaded without node_modules
 * (tests/integration/plugin-hud-node-modules-free.test.ts), and this module is part of that closure, so it cannot import
 * zod like the rest of src does.
 */
export function isWorkerBinaryAttestation(value: unknown): value is WorkerBinaryAttestation {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.status === 'skipped_platform') return true;
  return record.status === 'attested'
    && typeof record.path === 'string'
    && typeof record.realpath === 'string'
    && typeof record.dev === 'string'
    && typeof record.ino === 'string'
    && typeof record.uid === 'number'
    && typeof record.mode === 'number'
    && typeof record.size === 'string'
    && typeof record.mtimeNs === 'string'
    && Array.isArray(record.chain)
    && record.chain.every(entry => {
      const link = entry as Record<string, unknown> | null;
      return !!link && typeof link.path === 'string' && typeof link.dev === 'string' && typeof link.ino === 'string';
    });
}

export function isWorkerBinaryAttestEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_WORKER_BINARY_ATTEST === '1';
}

function attestationFailure(agentType: string, error: unknown): unknown {
  if (!(error instanceof BinaryAttestationRefusedError)) return error;
  return new Error(`worker_binary_attestation_failed:${agentType}:${error.code}`);
}

/** Preflight: attest the resolved binary when the switch is on. */
export function attestWorkerBinary(agentType: string, binaryPath: string): WorkerBinaryAttestation | undefined {
  if (!isWorkerBinaryAttestEnabled()) return undefined;
  try {
    return attestBinary(binaryPath);
  } catch (error) {
    throw attestationFailure(agentType, error);
  }
}

/** Right before a spawn or recovery: verify the stored attestation when the switch is on. */
export function assertWorkerBinaryAttested(
  agentType: string,
  attestation: WorkerBinaryAttestation | undefined,
  enabled: boolean = isWorkerBinaryAttestEnabled(),
): void {
  if (!enabled) return;
  if (!attestation) {
    throw attestationFailure(agentType, new BinaryAttestationRefusedError('attestation_missing'));
  }
  try {
    verifyAttestation(attestation);
  } catch (error) {
    throw attestationFailure(agentType, error);
  }
}