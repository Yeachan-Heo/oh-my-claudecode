import { type BigIntStats } from 'fs';
/**
 * Identity attestation for a resolved worker CLI binary.
 *
 * Path checks in model-contract.ts only prove where a binary was found. This
 * module records what the file is (dev:ino, size, mtime), which directories and
 * links the launch path passes through, and who can change each of them, then
 * re-checks that identity before each worker spawn. Gated by
 * OMC_WORKER_BINARY_ATTEST=1.
 */
export type BinaryAttestationRefusal = 'owner_untrusted' | 'file_writable_by_others' | 'ancestor_writable' | 'symlink_limit';
export type BinaryAttestationCode = BinaryAttestationRefusal | 'binary_replaced' | 'attestation_missing';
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
export type WorkerBinaryAttestation = AttestedBinary | {
    status: 'skipped_platform';
};
export declare class BinaryAttestationRefusedError extends Error {
    readonly code: BinaryAttestationCode;
    constructor(code: BinaryAttestationCode);
}
/**
 * Whether a directory above the binary can be changed by someone else: writable by others, or writable by its group
 * when that group is not the user's private group. A sticky directory is never refused.
 */
export declare function isWritableAncestor(stat: Pick<BigIntStats, 'mode' | 'gid'>, uid: number | undefined): boolean;
/** The kernel's own limit (Linux MAXSYMLINKS); a longer chain is refused instead of followed. */
export declare const SYMLINK_HOP_LIMIT = 40;
/**
 * Attest the binary at `binaryPath`. A symlink to an npm package is allowed. The binary itself must not be writable by
 * group or others, and every directory and symlink of the launch path must pass the checks of resolveAttestedPath: a
 * writer of a directory that holds a link, or a foreign owner of the link, could retarget it after the check and the
 * spawn would start an unchecked executable. Throws BinaryAttestationRefusedError with the refusal code.
 */
export declare function attestBinary(binaryPath: string): WorkerBinaryAttestation;
/**
 * Re-attest the same path and compare with the stored identity. A refusal
 * found now is reported with its own code; any other mismatch or a vanished
 * file is `binary_replaced`.
 */
export declare function verifyAttestation(attestation: WorkerBinaryAttestation): void;
/**
 * Validate a persisted attestation. Hand-written on purpose: the plugin and hook dist is loaded without node_modules
 * (tests/integration/plugin-hud-node-modules-free.test.ts), and this module is part of that closure, so it cannot import
 * zod like the rest of src does.
 */
export declare function isWorkerBinaryAttestation(value: unknown): value is WorkerBinaryAttestation;
export declare function isWorkerBinaryAttestEnabled(env?: NodeJS.ProcessEnv): boolean;
/** Preflight: attest the resolved binary when the switch is on. */
export declare function attestWorkerBinary(agentType: string, binaryPath: string): WorkerBinaryAttestation | undefined;
/** Right before a spawn or recovery: verify the stored attestation when the switch is on. */
export declare function assertWorkerBinaryAttested(agentType: string, attestation: WorkerBinaryAttestation | undefined, enabled?: boolean): void;
