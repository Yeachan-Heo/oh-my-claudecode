import { lstatSync, realpathSync, statSync, type BigIntStats } from 'fs';
import { dirname } from 'path';

/**
 * Identity attestation for a resolved worker CLI binary.
 *
 * Path checks in model-contract.ts only prove where a binary was found. This
 * module records what the file is (dev:ino, size, mtime) and who can change
 * the directories that hold it, then re-checks that identity before each
 * worker spawn. Gated by OMC_WORKER_BINARY_ATTEST=1.
 */

export type BinaryAttestationRefusal =
  | 'owner_untrusted'
  | 'file_writable_by_others'
  | 'ancestor_symlink'
  | 'ancestor_writable';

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
  mtimeMs: string;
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

function ancestorsOf(file: string): string[] {
  const dirs: string[] = [];
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    dirs.unshift(dir);
    if (dirname(dir) === dir) return dirs;
  }
}

/**
 * Attest the binary at `binaryPath`. The target is `realpathSync` of the path
 * (a symlink to an npm package is allowed). The binary itself must not be
 * writable by group or others. Every directory from the root down to the
 * target's parent must be a real directory owned by root or the current user.
 * Unless it has the sticky bit, such a directory must not be writable by others,
 * and must not be writable by its group unless that group is the user's private
 * group (see isUserPrivateGroup). Throws BinaryAttestationRefusedError with the
 * refusal code.
 */
export function attestBinary(binaryPath: string): WorkerBinaryAttestation {
  if (process.platform === 'win32') return { status: 'skipped_platform' };

  const realpath = realpathSync(binaryPath);
  const file = statSync(realpath, { bigint: true });
  assertTrustedOwner(file.uid);
  if ((file.mode & 0o022n) !== 0n) refuse('file_writable_by_others');

  const chain: BinaryAttestationChainEntry[] = [];
  for (const dir of ancestorsOf(realpath)) {
    const stat = lstatSync(dir, { bigint: true });
    if (stat.isSymbolicLink()) refuse('ancestor_symlink');
    assertTrustedOwner(stat.uid);
    if (isWritableAncestor(stat, process.getuid?.())) refuse('ancestor_writable');
    chain.push({ path: dir, dev: stat.dev.toString(), ino: stat.ino.toString() });
  }

  return {
    status: 'attested',
    path: binaryPath,
    realpath,
    dev: file.dev.toString(),
    ino: file.ino.toString(),
    uid: Number(file.uid),
    mode: Number(file.mode & 0o7777n),
    size: file.size.toString(),
    mtimeMs: file.mtimeMs.toString(),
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
    fresh.mtimeMs !== attestation.mtimeMs ||
    !sameChain
  ) {
    refuse('binary_replaced');
  }
}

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
    && typeof record.mtimeMs === 'string'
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
