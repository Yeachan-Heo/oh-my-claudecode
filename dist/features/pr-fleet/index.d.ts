/**
 * PR fleet: the registry of PRs that the PR fix loop keeps moving, and the escalation
 * of a PR to a human when the fix loop stops on it.
 *
 * Idea credit: qwen-code (Apache-2.0), takeover fleet visibility: a
 * `needs-human` label set on a stop, a second table of takeovers, and an
 * auto-release after a number of days with a per-run limit.
 *
 * All GitHub access goes through an injected `gh` runner, so the policy is
 * testable without a network. The registry lives in the OMC state root and a
 * corrupt file is an error, never a silent reset (a reset would lose the round
 * counts that decide escalation).
 */
import { type GhRunner } from '../../factory/map-ingest.js';
export declare const FLEET_TAKEOVER_LABEL = "omc:takeover";
export declare const FLEET_NEEDS_HUMAN_LABEL = "omc:needs-human";
export declare const NEEDS_HUMAN_MARKER = "<!-- omc-fleet needs-human -->";
export declare const AUTO_RELEASE_MARKER = "<!-- omc-fleet auto-release -->";
/** Takeovers released by one sweep at most. */
export declare const AUTO_RELEASE_LIMIT = 3;
export declare const FLEET_VERDICTS: readonly ["progress", "waiting", "ready", "blocked", "failed"];
export type FleetVerdict = (typeof FLEET_VERDICTS)[number];
export declare class FleetError extends Error {
}
/** The feature is off unless OMC_FLEET is exactly "1". */
export declare function fleetEnabled(env?: NodeJS.ProcessEnv): boolean;
export interface FleetSettings {
    maxRounds: number;
    autoReleaseDays: number;
}
/** Unset variables take the defaults; a malformed value is refused, not guessed. */
export declare function readFleetSettings(env?: NodeJS.ProcessEnv): FleetSettings;
export interface FleetContext {
    /** Directory holding pr-fleet.json (the OMC state directory, resolved by the caller). */
    stateDir: string;
    gh: GhRunner;
    settings: FleetSettings;
    /** Set by the caller from fleetEnabled(). Recording and rearming refuse to run while it is false. */
    enabled: boolean;
    now: number;
    /** How long a registry write waits for the lock. Defaults to 10 s; tests shorten it. */
    stateLockTimeoutMs?: number;
    /** How long a record, rearm or sweep waits for another process changing the same PR. Defaults to 3 min. */
    prLockTimeoutMs?: number;
}
export interface FleetEntry {
    repo: string;
    pr: number;
    rounds: number;
    lastRound: number;
    lastVerdict: FleetVerdict;
    consecutiveFailures: number;
    takeover: boolean;
    /** When the takeover began or was last re-armed; comments older than this do not count. */
    armedAt: string;
    /** When the PR was escalated to a human; null while the fix loop still works on it. */
    needsHumanAt: string | null;
    /** False while a persisted escalation's label and comment calls have not completed; the next record retries them. */
    escalationApplied?: boolean;
    /**
     * Names this takeover generation. The needs-human comment carries it, so a comment written by an older generation
     * never counts as the current one, however the clocks on either side moved.
     */
    generation?: string;
    /** True after a rearm recorded its intent but before its final registry write landed; the next record finishes it. */
    rearmPending?: boolean;
    /** When the rearm recorded its intent. A needs-human label that GitHub dates after this is a newer stop, not the one rearmed. */
    rearmIntentAt?: string;
    /** GitHub's time for the comment that announced this stop, when the stop was imported from another state root. */
    notifiedAt?: string | null;
    /** True once this PR's escalation label was applied on GitHub, so a missing label means it was removed elsewhere. */
    labelApplied?: boolean;
    /**
     * GitHub's time of the last needs-human label event before this stop's first add (null when there was none). Stored
     * before that add and kept by retries; absent on entries written before it existed. Only a label event after it dates this stop.
     */
    labelBaselineAt?: string | null | undefined;
    /** True while a release removed the takeover label and has not yet finished or restored it. */
    restoreTakeover?: boolean;
    releasedAt: string | null;
}
export interface FleetState {
    version: 1;
    prs: Record<string, FleetEntry>;
}
/**
 * Canonical `HOST/owner/name`: lowercase, with the host always explicit. A repo without a host takes gh's default host
 * (GH_HOST, else the only configured host, else github.com), so one repository never gets two registry keys.
 */
export declare function canonicalRepo(repo: string): string;
export declare function prKey(repo: string, pr: number): string;
export declare function readFleetState(stateDir: string): FleetState;
export interface RoundInput {
    repo: string;
    pr: number;
    round: number;
    verdict: FleetVerdict;
}
/**
 * Records one fix-loop round. The first record takes the PR over (`omc:takeover`).
 * Escalation happens once per PR: after `maxRounds` records, or after three
 * failed rounds in a row, the fix loop's stop gets `omc:needs-human` and one comment.
 * The round is persisted before escalation, and the escalation before its GitHub
 * calls, so a failed call leaves a stop that the next record still reports.
 */
/** The entry after a record, and whether the round was counted: a stop another state root escalated is adopted instead. */
export interface RoundOutcome {
    entry: FleetEntry;
    recorded: boolean;
}
export declare function recordFleetRound(ctx: FleetContext, rawInput: RoundInput): FleetEntry;
export declare function recordFleetRoundOutcome(ctx: FleetContext, rawInput: RoundInput): RoundOutcome;
export type FleetPrState = 'working' | 'conflicting' | 'ci-red' | 'idle' | 'needs-human';
export interface FleetListRow {
    repo: string;
    pr: number;
    title: string;
    state: FleetPrState;
}
/** Repository for a command without --repo: the one gh resolves in the working directory. */
export declare function resolveFleetRepo(ctx: FleetContext, repo?: string): string;
/** Every open PR that carries omc:takeover, with its state. */
export declare function listFleetPrs(ctx: FleetContext, input: string): FleetListRow[];
export interface SweepOutcome {
    pr: number;
    action: 'released' | 'skipped';
    reason: string;
}
/**
 * Releases the takeover of PRs that have stayed stopped longer than
 * autoReleaseDays: removes omc:takeover, leaves omc:needs-human, and comments
 * once. Candidates are the open takeover PRs whose escalation is older than the
 * limit; the oldest go first, at most AUTO_RELEASE_LIMIT per run. Each
 * candidate's entry, complete label set and needs-human label event are read
 * again under its PR lock right before the change, so a rearm that landed since
 * the list wins, and a stop recorded by another state root keeps its full time.
 */
export declare function sweepFleetPrs(ctx: FleetContext, input: string): SweepOutcome[];
/**
 * Clears an escalation after a person has looked at the PR: removes
 * omc:needs-human (a missing label is fine, it is already gone), restores
 * omc:takeover and starts the round counts again. The marker comments written
 * before the rearm no longer count, so the next escalation comments again.
 */
export declare function rearmFleetPr(ctx: FleetContext, input: string, pr: number): FleetEntry;
