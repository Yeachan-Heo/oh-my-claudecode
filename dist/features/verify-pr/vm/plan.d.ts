export declare const INPUT_SCHEMA = "verify-pr-input-v1";
export declare const OUTPUT_SCHEMA = "verify-pr-output-v1";
/** Guest ceiling for the bundle; a caller budget above it is refused, never raised. */
export declare const MAX_BUNDLE_BYTES: number;
export declare const MAX_MANIFEST_BYTES: number;
export declare const MAX_SCENARIO_BYTES: number;
export declare const MAX_OUTPUT_BYTES: number;
/** Ceiling for the per-run limit: the manifest and the run config both refuse more. */
export declare const MAX_TIMEOUT_SEC = 3600;
/** Added to twice the per-run limit: the round deadline also covers boot, the bundle transfer and the two checkouts. */
export declare const ROUND_MARGIN_SEC = 300;
/** A channel transfer that makes no progress for this long is closed on both sides. */
export declare const CHANNEL_IDLE_MS = 60000;
/** Vsock ports the guest connects to on the host (CID 2). The guest image must use the same numbers. */
export declare const INPUT_PORT = 5000;
export declare const OUTPUT_PORT = 5001;
/** Firecracker only. vfkit was removed: its argv had no root device and no initrd, so the image could not boot. */
export declare const VM_KINDS: readonly ["firecracker"];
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
/** Strict parse of the manifest: unknown and missing fields are refused, every field is typed. */
export declare function parseManifest(value: unknown): InputManifest;
/** The manifest bytes the host sends and the digest it pins: canonical JSON, so key order cannot change the digest. */
export declare function manifestText(manifest: InputManifest): string;
export declare function manifestSha256(manifest: InputManifest): string;
/** Fresh entropy for a round that does not pin its own. */
export declare function newEntropyHex(): string;
/** The deadline of a whole round: head and base can each run to their limit, and boot and transfer take the margin. */
export declare function roundDeadlineMs(timeoutSec: number): number;
export interface VmConfig {
    vmm: VmKind;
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
/** Parses the run config given with `--config`. The old `trustedInputDigest` key is refused; the pin is `manifestSha256`. */
export declare function parseVmConfig(text: string): VmConfig;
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
export declare function buildVmmInvocation(config: VmConfig, layout: VmLayout): VmmInvocation;
