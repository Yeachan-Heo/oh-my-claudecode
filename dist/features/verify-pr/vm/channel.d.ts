import { OUTPUT_SCHEMA } from './plan.js';
export interface StagedBundle {
    path: string;
    bytes: number;
    sha256: string;
}
/**
 * Writes the round bundle to `dest`. The base and head OIDs are named by temporary refs in the round clone,
 * which are deleted in every case. A failed write removes only its own temporary file.
 */
export declare function stageBundle(options: {
    clone: string;
    baseOid: string;
    headOid: string;
    dest: string;
    budgetBytes: number;
}): Promise<StagedBundle>;
/** One frame: the `OK <length>` line, then the payload. */
export declare function frame(payload: Buffer): Buffer;
export type ChannelServer = Listener;
interface Listener {
    close(): Promise<void>;
}
export interface InputSource {
    /** Canonical manifest bytes. */
    manifest: Buffer;
    scenario: Buffer;
    bundlePath: string;
    bundleBytes: number;
}
/**
 * Serves the round inputs to each connecting guest: manifest, scenario, then the bundle, then a half-close.
 * A connection that makes no progress for `idleMs` is destroyed, so a peer that stops reading cannot hold it.
 */
export declare function serveInputs(socketPath: string, source: InputSource, idleMs?: number): Promise<ChannelServer>;
export interface GuestLog {
    exitCode: number;
    log: string;
}
export interface GuestOutput {
    schemaVersion: typeof OUTPUT_SCHEMA;
    head: GuestLog;
    base: GuestLog;
}
export interface OutputChannel {
    /** Resolves with the guest logs from the first output frame. */
    result: Promise<GuestOutput>;
    close(): Promise<void>;
}
/** Listens for the guest's single output frame. A connection idle for `idleMs` is destroyed. */
export declare function listenForOutput(socketPath: string, idleMs?: number): Promise<OutputChannel>;
export {};
