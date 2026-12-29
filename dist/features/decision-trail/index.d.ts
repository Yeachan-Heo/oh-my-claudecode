export declare const DECISION_TRAIL_HEADER = "ts\ttask\tdecision\trejected\tevidence";
export type DecisionTrailIdentity = {
    readonly taskSlug: string;
    readonly runId: string;
} & ({
    readonly event: 'run-start' | 'decision' | 'run-end';
    readonly supersedes?: never;
} | {
    readonly event: 'correction';
    readonly supersedes: number;
});
export type DecisionTrailEntry = DecisionTrailIdentity & {
    readonly ts?: string;
    /** Include the chosen action, its reason, and its result or current state. */
    readonly decision: string;
    /** Alternatives and why they lost, or an explicit "None considered". */
    readonly rejected: string;
    /** A command, observation, or resolving evidence pointer supplied by the caller. */
    readonly evidence: string;
};
export interface DecisionTrailRow {
    /** Physical line number, starting at 2 after the header; stable for corrections. */
    readonly line: number;
    readonly ts: string;
    /** JSON identity tag for new rows; the original task cell for legacy rows. */
    readonly task: string;
    readonly decision: string;
    readonly rejected: string;
    readonly evidence: string;
    /** Absent only for inherited, untagged five-column rows. */
    readonly identity?: DecisionTrailIdentity;
}
/** Pre-scope trail location; still reopened when the scoped file does not exist yet. */
export declare function legacyDecisionTrailPath(taskSlug: string, worktreeRoot?: string, env?: NodeJS.ProcessEnv): string;
/** Follow the native ledger's state-root/project/state layout, including redirected roots. */
export declare function defaultDecisionTrailPath(taskSlug: string, worktreeRoot?: string, env?: NodeJS.ProcessEnv): string;
/** Append caller-supplied notes, not authenticated verification or permission grants. */
export declare function appendDecisionTrail(trailPath: string, entry: DecisionTrailEntry): Promise<DecisionTrailRow>;
/** Read a consistent snapshot; malformed history is reported, never silently skipped. */
export declare function readDecisionTrail(trailPath: string): Promise<DecisionTrailRow[]>;
