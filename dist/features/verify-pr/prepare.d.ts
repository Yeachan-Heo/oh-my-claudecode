export declare const EXECUTION_MODES: readonly ["container", "vm", "microvm", "host", "waived"];
export type ExecutionMode = (typeof EXECUTION_MODES)[number];
export interface PrepareOptions {
    pr: number;
    repo: string;
    execution: ExecutionMode;
    /** Host-side maintainer decision that the PR head may run on this machine. */
    trustPrHead?: boolean;
    /** Permalink of an approval comment: `https://github.com/<repo>/pull/<n>#issuecomment-<id>`. */
    approval?: string;
    /** Why no host or vm approval is needed; required for waived, where no PR code runs on the host. */
    reason?: string;
    /** Where context.json is written. */
    contextOut: string;
    /** Git URL of the repository; defaults to its GitHub URL. */
    cloneUrl?: string;
    omcRoot: string;
    /** Root of the shallow repository cache (`~/.cache/omc-verify/repo-cache` in use). */
    cacheRoot: string;
    /** Register the round with the watch gate before preparing it. */
    watch?: boolean;
    now?: Date;
}
export interface Approval {
    mode: ExecutionMode | 'container';
    source: string;
    basis: string;
    by: string;
    permission: string;
    head: string;
    round: number;
    reason: string;
    approval?: string;
}
export interface PrepareResult {
    roundDir: string;
    context: PrepareContext;
    digest: string;
}
export interface PrepareContext {
    schema: 1;
    repo: string;
    pr: number;
    round: number;
    roundDir: string;
    headSha: string;
    baseSha: string;
    registrationNonce: string;
    /** Non-merge commits of base..head, listed before any PR code runs. */
    productionCommits: string[];
    executionApproval: Approval;
}
export declare function roundsRoot(omcRoot: string): string;
export declare function watchStateDir(omcRoot: string): string;
/**
 * Consent records of host, vm and microvm rounds. They live in the user's global OMC state directory, never in a repository, so no file
 * a PR can write (including its own `.omc`) can place one. Lookup does not depend on the working directory.
 */
export declare function consentDir(): string;
/** The record of one round, named by the hash of the real path of its directory: a symlink or a /proc/self/cwd alias names the same record. */
export declare function consentPath(roundDir: string): string;
/** What prepare approved for a host, vm or microvm round: the round, its head, its mode and the approval it rests on. */
export interface RoundConsent {
    schema: 1;
    roundDir: string;
    pr: number;
    round: number;
    headSha: string;
    mode: 'host' | 'vm' | 'microvm';
    approval: Approval;
}
export declare function writeConsent(consent: RoundConsent): void;
/** The consent record of a round, or undefined when prepare wrote none (container rounds have none). */
export declare function readConsent(roundDir: string): RoundConsent | undefined;
/** Ids of every issue comment on the PR, in API order. */
export declare function commentIds(repo: string, pr: number): number[];
/** Pins the PR head into a round directory and writes context.json. */
export declare function prepareRound(options: PrepareOptions): PrepareResult;
