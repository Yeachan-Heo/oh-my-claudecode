import { type SpawnSyncReturns } from 'node:child_process';
import { type ContainerRuntime } from '../../team/container-launch.js';
import { type PrepareContext, type RoundConsent } from './prepare.js';
export declare const CONTAINER_IMAGE = "node:22-bookworm";
export declare const CONTAINER_HOME = "/tmp/home";
export interface ContainerGate {
    mode: 'container';
    runtime: ContainerRuntime;
    name: string;
    image: string;
    nonceSha256: string;
}
export interface ExecResult {
    exitCode: number;
    logFile: string;
}
/** The docker client sees the host environment minus every secret-shaped variable. */
export declare function scrubbedEnv(source?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export declare function runtimeCall(runtime: ContainerRuntime, args: readonly string[], input?: string, timeoutMs?: number): SpawnSyncReturns<string>;
/**
 * The consent of a host, vm or microvm round, or undefined for a container round. The consent is the record prepare wrote in the user's
 * OMC state directory, outside every repository, and the round's boundary.json must equal the approval in it. The PR code writes inside the round, so a
 * boundary.json that names host or vm without a record is refused, and so is a record for another round, or one whose mode or
 * head disagrees with its approval.
 */
export declare function consentOf(roundDir: string): RoundConsent | undefined;
/** Builds and starts the detached container, writes the nonce into it, and writes the gate and boundary files. */
export declare function startContainer(options: {
    context: PrepareContext;
    runtime: ContainerRuntime;
    uid: number;
    gid: number;
    image?: string;
    runTimeoutMs?: number;
}): ContainerGate;
/**
 * Runs one command for the round, with its numbered exec log: in the started container for a container round, on this
 * machine in the PR clone for a host or vm round.
 */
export declare function execInRound(options: {
    roundDir: string;
    timeoutSec: number;
    argv: readonly string[];
}): Promise<ExecResult>;
/** Removes the round's container by name; a container that is already gone is not an error. A host or vm round has none. */
export declare function stopRound(roundDir: string): void;
/** The git object ids of a round's context: the only 40-digit hex strings an artifact may carry. */
export interface ScanContext {
    headSha: string;
    baseSha: string;
    productionCommits: readonly string[];
}
/**
 * Names (relative to the round) of PR-produced artifacts in which maskSecrets changes the text. A PNG file is uploaded
 * as it is, so its text is checked too (see pngText), with the narrow maskHighConfidenceSecrets profile: this finds a secret
 * stored as plain bytes (a text chunk, data appended after IEND), not one that shows in the picture.
 * The report's `Verified head`, mutations.json and the per-commit list carry git object ids of the round's own context, and
 * those are let through. Any other 40- or 64-digit hex string is treated as a possible secret.
 */
export declare function scanArtifacts(roundDir: string, context: ScanContext): string[];
