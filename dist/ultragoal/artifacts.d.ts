import { type TreeBinding } from '../lib/tree-binding.js';
export declare const ULTRAGOAL_DIR = ".omc/ultragoal";
export declare const ULTRAGOAL_BRIEF = "brief.md";
export declare const ULTRAGOAL_GOALS = "goals.json";
export declare const ULTRAGOAL_LEDGER = "ledger.jsonl";
export declare const ULTRAGOAL_DECISIONS = "decisions.jsonl";
export declare const ULTRAGOAL_PLANS_SUBDIR = "plans";
/** Line printed by `omc ultragoal status` once every story is resolved; the aggregate /goal condition quotes it. */
export declare const ULTRAGOAL_DONE_LINE = "ultragoal: DONE (all stories resolved)";
/**
 * Multi-plan support (Wave 2 — multi-repo workspace parallelism).
 *
 * Legacy layout (single plan per repo, default for backwards compatibility):
 *   .omc/ultragoal/{brief.md, goals.json, ledger.jsonl}
 *
 * Multi-plan layout (opt-in via planId argument or --plan-id / --auto-plan-id CLI flag):
 *   .omc/ultragoal/plans/{planId}/{brief.md, goals.json, ledger.jsonl}
 *
 * planId is a stable string. Auto-generated form: "{ms}-{slug}" where slug is
 * derived from the first non-empty title in the brief.
 *
 * Plan resolution order when planId is not passed:
 *   1. legacy goals.json if present (covers monorepo single-session)
 *   2. exactly one plan under plans/ → use it
 *   3. zero or many → caller must pass planId
 */
export type UltragoalStatus = 'pending' | 'in_progress' | 'complete' | 'failed' | 'review_blocked';
export type UltragoalClaudeGoalMode = 'aggregate' | 'per_story';
export type UltragoalSteeringMutationKind = 'add_subgoal' | 'split_subgoal' | 'reorder_pending' | 'revise_pending_wording' | 'mark_blocked_superseded' | 'unblock_goal' | 'annotate_ledger';
/** `superseded`: replaced by goals in `supersededBy`; `blocked`: no replacement, the plan cannot end until unblock_goal. */
export type UltragoalSteeringStatus = 'superseded' | 'blocked';
/** Advisory triage of a blocker: `human_blocked` means only the user can clear it. */
export type BlockerClassification = 'resolvable' | 'human_blocked';
export declare const BLOCKER_CLASSIFICATIONS: readonly BlockerClassification[];
export declare const ULTRAGOAL_STEERING_MUTATION_KINDS: readonly UltragoalSteeringMutationKind[];
export interface UltragoalItem {
    id: string;
    title: string;
    objective: string;
    status: UltragoalStatus;
    tokenBudget?: number;
    attempt: number;
    createdAt: string;
    updatedAt: string;
    startedAt?: string;
    completedAt?: string;
    failedAt?: string;
    reviewBlockedAt?: string;
    evidence?: string;
    failureReason?: string;
    steeringStatus?: UltragoalSteeringStatus;
    /** Set on goals that steering added (counted by OMC_ULTRAGOAL_MAX_STEER_GOALS). */
    createdBySteer?: true;
    /** Replacement goals of a superseded goal, in schedule order. */
    supersededBy?: string[];
    /** The goal this one replaces, set on replacement goals. */
    supersedes?: string[];
}
export interface UltragoalAggregateCompletion {
    status: 'complete';
    completedAt: string;
    evidence: string;
    claudeGoal?: unknown;
}
export interface UltragoalPlan {
    version: 1;
    /**
     * Stable plan identifier. When undefined, the plan uses the legacy
     * single-plan layout (.omc/ultragoal/{brief.md,goals.json,ledger.jsonl}).
     * When set, artifacts live under .omc/ultragoal/plans/{planId}/.
     */
    planId?: string;
    createdAt: string;
    updatedAt: string;
    briefPath: string;
    goalsPath: string;
    ledgerPath: string;
    claudeGoalMode?: UltragoalClaudeGoalMode;
    claudeObjective?: string;
    /** Set on plans whose stored claudeObjective ends with the status-output proof clause. */
    claudeObjectiveProof?: 'status-output';
    aggregateCompletion?: UltragoalAggregateCompletion;
    activeGoalId?: string;
    /** Written by every plan save: whether the plan is done (isUltragoalDone). The Stop and /goal hooks read it first. */
    resolved?: boolean;
    goals: UltragoalItem[];
}
export interface UltragoalLedgerEntry {
    ts: string;
    event: 'plan_created' | 'goal_started' | 'goal_resumed' | 'goal_completed' | 'goal_blocked' | 'goal_failed' | 'goal_retried' | 'aggregate_completed' | 'goal_added' | 'final_review_failed' | 'goal_review_blocked' | 'goal_user_blocked' | 'steering_accepted' | 'steering_rejected' | 'blocker_classified';
    goalId?: string;
    status?: UltragoalStatus;
    /** Set on steering entries: the mutation kind the entry records. */
    steeringKind?: UltragoalSteeringMutationKind;
    /** Set on blocker_classified entries. */
    classification?: BlockerClassification;
    message?: string;
    claudeGoal?: unknown;
    evidence?: string;
    qualityGate?: UltragoalQualityGate;
    /** Tree the final gate or the review blockers were judged on. */
    boundTo?: TreeBinding;
    /** Set on a final_review_failed row the review blocker ceiling refused: the round was not applied and the goal stays in progress. */
    capped?: boolean;
}
export interface CreateUltragoalOptions {
    brief: string;
    goals?: Array<{
        title?: string;
        objective: string;
        tokenBudget?: number;
    }>;
    claudeGoalMode?: UltragoalClaudeGoalMode;
    now?: Date;
    force?: boolean;
    /**
     * Explicit plan id; writes to .omc/ultragoal/plans/{planId}/. Mutually
     * exclusive with autoPlanId. When both omitted, plan uses legacy layout.
     */
    planId?: string;
    /**
     * Auto-generate a plan id from the brief title and current time.
     * Format: "{epochMs}-{slug}". Enables safe parallel ultragoal runs in
     * multi-repo workspaces sharing one .omc/.
     */
    autoPlanId?: boolean;
}
export interface StartNextOptions {
    now?: Date;
    retryFailed?: boolean;
    goalId?: string;
    planId?: string;
    /** The quota horizon basis the caller acted on. Any other basis is refused as stale_basis (OMC_QUOTA_HORIZON=1). */
    basis?: string;
}
export interface CheckpointOptions {
    goalId: string;
    status: Extract<UltragoalStatus, 'complete' | 'failed'> | 'blocked';
    evidence?: string;
    claudeGoal?: unknown;
    qualityGate?: unknown;
    allowActiveFinalClaudeGoal?: boolean;
    /** Strict final gate (also OMC_ULTRAGOAL_STRICT_GATE=1): refuse without review records bound to the tree. */
    strict?: boolean;
    now?: Date;
    planId?: string;
}
export interface AddUltragoalGoalOptions {
    title: string;
    objective: string;
    evidence?: string;
    now?: Date;
    planId?: string;
}
export interface RecordFinalReviewBlockersOptions extends AddUltragoalGoalOptions {
    goalId: string;
    claudeGoal?: unknown;
}
export interface RecordUserBlockerOptions {
    goalId: string;
    evidence: string;
    planId?: string;
}
export interface SteerUltragoalOptions {
    /** Raw kind from the command line; validated against ULTRAGOAL_STEERING_MUTATION_KINDS. */
    kind: string;
    /** Target goal of split_subgoal, revise_pending_wording, mark_blocked_superseded and unblock_goal. */
    goalId?: string;
    /** add_subgoal goal title, or the revised title of revise_pending_wording. */
    title?: string;
    /** add_subgoal goal objective, or the revised objective of revise_pending_wording. */
    objective?: string;
    /** Replacement goals of split_subgoal (required) and mark_blocked_superseded (optional). */
    children?: Array<{
        title?: string;
        objective?: string;
    }>;
    /** Goal ids of reorder_pending in the requested order; they fill the slots of the pending goals. */
    order?: string[];
    evidence?: string;
    rationale?: string;
    now?: Date;
    planId?: string;
}
export interface SteerUltragoalResult {
    plan: UltragoalPlan;
    accepted: boolean;
    reasons: string[];
    goal?: UltragoalItem;
}
export interface UltragoalQualityGate {
    aiSlopCleaner: {
        status: 'passed';
        evidence: string;
    };
    verification: {
        status: 'passed';
        commands: string[];
        evidence: string;
    };
    codeReview: {
        recommendation: 'APPROVE';
        architectStatus: 'CLEAR';
        evidence: string;
    };
}
export declare class UltragoalError extends Error {
}
export declare function ultragoalDir(cwd: string, planId?: string): string;
export declare function ultragoalBriefPath(cwd: string, planId?: string): string;
export declare function ultragoalGoalsPath(cwd: string, planId?: string): string;
export declare function ultragoalLedgerPath(cwd: string, planId?: string): string;
/** Operator decisions (human_reward rows), next to ledger.jsonl; the ledger and goals.json never change for them. */
export declare function ultragoalDecisionsPath(cwd: string, planId?: string): string;
/**
 * List all multi-plan IDs under .omc/ultragoal/plans/.
 * Returns an empty array when the plans/ subdir doesn't exist.
 */
export declare function listUltragoalPlanIds(cwd: string): Promise<string[]>;
/**
 * Resolve which plan a CLI command should target.
 *
 *  - explicitPlanId wins.
 *  - Legacy goals.json (no planId) wins next, for backwards compat.
 *  - If exactly one multi-plan exists, that one is selected.
 *  - Otherwise throws UltragoalError with the list of candidate planIds.
 */
export declare function resolveActivePlanId(cwd: string, explicitPlanId?: string): Promise<string | undefined>;
/**
 * Record the plan as `plan_id` in the active ultragoal mode state of a session. The Stop hook reads that field to find the plan
 * when several exist (scripts/lib/ultragoal-plan.mjs). The sessions are tried in turn: OMC_SESSION_ID, then the session of the
 * Claude Code host that runs the Bash command (CLAUDE_CODE_SESSION_ID and its aliases, the id the hooks read from their
 * payload); the first one with an active ultragoal state is recorded. Nothing is written when neither has one. The commands
 * call it after they succeeded, so a refused command leaves the session's plan_id unchanged.
 */
export declare function recordSessionPlanId(cwd: string, planId: string | undefined): void;
export declare function isFinalRunCompletionCandidate(plan: UltragoalPlan, goal: UltragoalItem): boolean;
export declare function isUltragoalDone(plan: UltragoalPlan): boolean;
export declare function deriveGoalCandidates(brief: string): Array<{
    title: string;
    objective: string;
}>;
export declare function readUltragoalPlan(cwd: string, planId?: string): Promise<UltragoalPlan>;
export declare function createUltragoalPlan(cwd: string, options: CreateUltragoalOptions): Promise<UltragoalPlan>;
export declare function summarizeUltragoalPlan(plan: UltragoalPlan): {
    total: number;
    pending: number;
    inProgress: number;
    complete: number;
    failed: number;
    reviewBlocked: number;
    superseded: number;
    steeringBlocked: number;
    aggregateComplete: boolean;
    activeGoalId?: string;
};
export declare function addUltragoalGoal(cwd: string, options: AddUltragoalGoalOptions): Promise<{
    plan: UltragoalPlan;
    goal: UltragoalItem;
}>;
/**
 * The session the quota packet is named with. The hooks name the quota cache with the host's session, so the host's session of this Bash command
 * comes first (CLAUDE_CODE_SESSION_ID), then OMC_SESSION_ID: a shell that exports a different OMC_SESSION_ID must not change the packet read.
 */
export declare function horizonSessionId(): string;
export declare function startNextUltragoal(cwd: string, options?: StartNextOptions): Promise<{
    plan: UltragoalPlan;
    goal: UltragoalItem | null;
    resumed: boolean;
    done: boolean;
}>;
/**
 * Reviews the strict gate needs: the role, and the verdict its record must carry. OMC_ULTRAGOAL_STRICT_REVIEWERS
 * lists the roles, comma-separated, and replaces the default (code-reviewer and architect): `critic` alone requires only the
 * critic. A value that names no role is refused, since it would require no review at all.
 */
export declare function requiredReviews(): Array<{
    role: string;
    verdict: string;
}>;
export declare function strictGateFromEnv(): boolean;
/** Boundary review (OMC_ULTRAGOAL_BOUNDARY_REVIEW=1): every complete checkpoint, not only the final one, needs bound reviewer records. */
export declare function boundaryReviewFromEnv(): boolean;
export declare function checkpointUltragoal(cwd: string, options: CheckpointOptions): Promise<UltragoalPlan>;
/**
 * Mutates the plan through a steering proposal. A proposal without evidence or rationale, or one that
 * does not fit the plan, changes nothing and leaves a steering_rejected entry in the ledger.
 */
export declare function steerUltragoal(cwd: string, options: SteerUltragoalOptions): Promise<SteerUltragoalResult>;
export interface ClassifyBlockerOptions {
    /** Raw value from the command line; validated against BLOCKER_CLASSIFICATIONS. */
    classification: string;
    evidence?: string;
    now?: Date;
    planId?: string;
}
/**
 * Records the triage of the blocker that stops the active goal. Advisory: the plan is not changed and no hook refuses
 * anything because of it; a human_blocked classification only lets the Stop hook release the turn when its switch is on.
 */
export declare function classifyBlocker(cwd: string, options: ClassifyBlockerOptions): Promise<{
    plan: UltragoalPlan;
    goal: UltragoalItem;
}>;
/** Ledger events that end a blocker classification: after any of them the classification no longer describes the active goal. */
export declare const CLASSIFICATION_STALE_EVENTS: ReadonlySet<UltragoalLedgerEntry['event']>;
/** The last blocker classification in the ledger, with `valid` set when it names the active goal and no later event ended it. */
export declare function lastBlockerClassification(cwd: string, planId?: string): Promise<{
    classification: BlockerClassification;
    goalId: string;
    evidence: string;
    valid: boolean;
} | null>;
export declare function recordFinalReviewBlockers(cwd: string, options: RecordFinalReviewBlockersOptions): Promise<{
    plan: UltragoalPlan;
    blockedGoal: UltragoalItem;
    addedGoal: UltragoalItem;
}>;
/**
 * Records in the ledger that only the user can unblock the goal, before the agent asks one question. The goal status is
 * not changed, so the run stays in progress and the row stays visible to the final review.
 */
export declare function recordUserBlocker(cwd: string, options: RecordUserBlockerOptions): Promise<{
    plan: UltragoalPlan;
    goal: UltragoalItem;
}>;
declare const planFileAt: {
    brief: typeof ultragoalBriefPath;
    goals: typeof ultragoalGoalsPath;
    ledger: typeof ultragoalLedgerPath;
};
/** A plan file as the model reads it from cwd: relative to cwd, and the same file wherever the state root is (git root, OMC_STATE_DIR). */
export declare function planPathFromCwd(cwd: string, planId: string | undefined, file: keyof typeof planFileAt): string;
/**
 * The /goal handoff for the goal. `cwd` is the directory the instruction is shown from; the CLI runs in it. `replanHints` is the
 * advisory [REPLAN HINTS] block (OMC_REPLAN_HINTS=1), appended after the handoff; it never changes which goal is started.
 */
export declare function buildClaudeGoalInstruction(goal: UltragoalItem, plan: UltragoalPlan, cwd?: string, replanHints?: string): string;
export {};
