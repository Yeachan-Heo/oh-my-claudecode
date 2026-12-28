/**
 * Human reward for one ultragoal goal: `omc ultragoal reward preview|apply`.
 *
 * The record follows the human_reward part of decision_write_contract_v0 in loopx (Apache-2.0,
 * docs/reference/contracts/reward-gate-direct-write-contract.md): the contract fields, the rejection of unknown fields
 * and private-looking text, and the preview_id handshake. The judgment is bound to one run: `target_ref` is the ts of
 * the goal_started row of the goal in ledger.jsonl. The record is appended to decisions.jsonl and nothing else is written.
 * The private-text rules are the boundary owner's (scripts/lib/public-safe-text.mjs).
 */
export declare const REWARD_DECISION_KIND = "human_reward";
export declare const REWARD_SOURCE_OF_TRUTH = "run_bound_human_reward_overlay";
export declare const REWARD_WRITE_EFFECT = "appends one human_reward row to decisions.jsonl; goals.json and ledger.jsonl stay unchanged";
export declare const REWARD_PROJECT_AGENT_VISIBILITY = "omc ultragoal status lists the reward in its text output";
export type RewardErrorCode = 'invalid_input' | 'unknown_target' | 'stale_preview';
export declare class RewardError extends Error {
    readonly code: RewardErrorCode;
    constructor(code: RewardErrorCode, message: string);
}
/** The raw fields as the command line gives them. */
export interface RewardInput {
    goalId: string;
    target: string;
    reward: string;
    reason: string;
    decision?: string;
    followUp?: string;
}
/** Organization markers and allowed URLs of the public boundary configuration (scripts/lib/public-boundary.mjs). */
export interface PublicTextSettings {
    orgMarkers: string[];
    allowedUrls: string[];
}
export interface RewardPayload {
    decision_kind: typeof REWARD_DECISION_KIND;
    goal_id: string;
    target_ref: string;
    decision: string;
    reward: number;
    reason_summary: string;
    follow_up?: string;
    source_of_truth: typeof REWARD_SOURCE_OF_TRUTH;
    write_effect: string;
    project_agent_visibility: string;
}
export interface RewardArgs {
    action: 'preview' | 'apply';
    input: RewardInput;
    previewId?: string;
    planId?: string;
    json: boolean;
}
/**
 * Parses the words after `omc ultragoal reward`. Unknown options, positional words and an option without a value are
 * refused: a field the contract does not name is never ignored.
 */
export declare function parseRewardArgs(args: readonly string[]): RewardArgs;
/** Checks the fields and builds the human_reward payload. Nothing is read from the repository here. */
export declare function validateRewardInput(input: RewardInput, settings: PublicTextSettings): RewardPayload;
export interface RewardOptions {
    planId?: string;
    settings: PublicTextSettings;
}
export type RewardPreview = RewardPayload & {
    preview_id: string;
};
/** SHA-256 of the canonical payload and the number of rows already in decisions.jsonl. */
export declare function rewardPreviewId(payload: RewardPayload, decisionRows: number): string;
/**
 * Checks the input and the target, and returns the payload with its preview_id. Writes nothing: `apply` recomputes the
 * same id from the same input and refuses when the id differs (a changed payload or another decisions row).
 */
export declare function previewHumanReward(cwd: string, input: RewardInput, options: RewardOptions): Promise<RewardPreview>;
export type RewardRecord = RewardPreview & {
    ts: string;
};
/**
 * Appends the reward as one row of decisions.jsonl, when the preview id recomputed from the same input still matches.
 * This is the only write of the feature; goals.json and ledger.jsonl are not touched.
 */
export declare function applyHumanReward(cwd: string, input: RewardInput, previewId: string, options: RewardOptions): Promise<RewardRecord>;
export type HumanRewardRow = RewardRecord;
/** The human_reward rows of the plan, in file order. Other rows and unreadable lines are skipped. */
export declare function readHumanRewards(cwd: string, planId?: string): Promise<HumanRewardRow[]>;
/**
 * Why `reward apply` is refused, or null. An agent is refused on the usual routes: a Claude Code child session is an agent
 * process, and a stdin that is not a terminal is a pipe or a script. The user runs apply in a terminal. The PreToolUse
 * guard in pre-tool-enforcer.mjs refuses the Bash and file-write routes it can see; it does not stop every possible script.
 */
export declare function applyRefusal(env: NodeJS.ProcessEnv, stdinIsTTY: boolean): string | null;
