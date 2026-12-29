/**
 * `omc adapt <target> <op>`: read-only evidence about the adapter targets (herdr,
 * openclaw). Every op only reads; nothing is written.
 *
 * Each capability names its owner: `omc-owned` (OMC writes and reads it),
 * `shared-contract` (the target's documented protocol) or `target-observed`
 * (seen in the target's environment; not confirmed by the target itself).
 */
export declare const ADAPT_TARGETS: readonly ["herdr", "openclaw"];
export declare const ADAPT_OPS: readonly ["probe", "status", "envelope", "doctor"];
export type AdaptTarget = (typeof ADAPT_TARGETS)[number];
export type AdaptOp = (typeof ADAPT_OPS)[number];
export type CapabilityOwner = 'omc-owned' | 'shared-contract' | 'target-observed';
export interface AdaptOptions {
    json?: boolean;
    cwd?: string;
}
/**
 * Run one `omc adapt` op. Returns the process exit code: 0 for a report, 2 when OMC_ADAPT is not 1 (nothing is read), and
 * 2 for an unknown target or op. Output goes to stdout as JSON with --json.
 */
export declare function adaptCommand(target: string, op: string, options?: AdaptOptions): Promise<number>;
