/**
 * Provider-neutral sandbox snapshot and fork SPI.
 *
 * Record shapes and fidelity tiers follow the loopx RFC provider-neutral-sandbox-snapshot-fork-spi-v0 (Apache-2.0).
 * The local_worktree provider, added in a later part of this change, is the only one; a provider adds what its backend can do.
 */
/** Fidelity tiers, from the least to the most faithful. */
export const FIDELITY_TIERS = [
    'filesystem_only',
    'filesystem_and_env',
    'process_tree_quiesced',
    'microvm_memory_exact',
];
export class SandboxError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'SandboxError';
    }
}
/** Whether a provider whose peak is `peak` reaches the requested tier. The order is the order of FIDELITY_TIERS. */
export function isTierAchievable(requested, peak) {
    return FIDELITY_TIERS.indexOf(requested) <= FIDELITY_TIERS.indexOf(peak);
}
/** Checks a snapshot request before it runs: a tier above the provider peak is unavailable. */
export function assertSnapshotRequest(handle, target, peak) {
    if (!isTierAchievable(target, peak)) {
        throw new SandboxError('fidelity_unavailable', `${handle.provider_id} reaches ${peak} at most; ${target} is not available`);
    }
}
