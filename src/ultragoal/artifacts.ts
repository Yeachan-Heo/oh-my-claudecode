import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  formatClaudeGoalReconciliation,
  parseClaudeGoalSnapshot,
  reconcileClaudeGoalSnapshot,
} from '../goal-workflows/claude-goal-snapshot.js';
import { readModeState, writeModeState } from '../lib/mode-state-io.js';
import { resolveHostBashSessionId, resolveSessionId } from '../lib/session-id.js';
import { getOmcRoot, resolveSessionStateAnchor } from '../lib/worktree-paths.js';
import { currentHorizon } from '../../scripts/lib/quota-horizon.mjs';
import { currentTreeBinding, TREE_BINDING_BUDGET_MS, type TreeBinding } from '../lib/tree-binding.js';
import { readTrackingState } from '../hooks/subagent-tracker/index.js';
import { roleOfAgentType } from '../hooks/subagent-tracker/stop-gate.js';
import { readReviewRecords, type ReviewRecord } from './review-records.js';
import { buildValidationPlan, type ValidationLane } from './validation-policy.js';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { recordReview, repoState } from '../../scripts/lib/finalize-receipts.mjs';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { missingCommandReceipts } from '../../scripts/lib/finalize-verdict.mjs';
import { readProjectFinalizeSection } from '../../scripts/lib/finalize-config.mjs';

export const ULTRAGOAL_DIR = '.omc/ultragoal';
export const ULTRAGOAL_BRIEF = 'brief.md';
export const ULTRAGOAL_GOALS = 'goals.json';
export const ULTRAGOAL_LEDGER = 'ledger.jsonl';
export const ULTRAGOAL_DECISIONS = 'decisions.jsonl';
export const ULTRAGOAL_PLANS_SUBDIR = 'plans';
/** Line printed by `omc ultragoal status` once every story is resolved; the aggregate /goal condition quotes it. */
export const ULTRAGOAL_DONE_LINE = 'ultragoal: DONE (all stories resolved)';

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
export type UltragoalSteeringMutationKind =
  | 'add_subgoal'
  | 'split_subgoal'
  | 'reorder_pending'
  | 'revise_pending_wording'
  | 'mark_blocked_superseded'
  | 'unblock_goal'
  | 'annotate_ledger';
/** `superseded`: replaced by goals in `supersededBy`; `blocked`: no replacement, the plan cannot end until unblock_goal. */
export type UltragoalSteeringStatus = 'superseded' | 'blocked';
/** Advisory triage of a blocker: `human_blocked` means only the user can clear it. */
export type BlockerClassification = 'resolvable' | 'human_blocked';
export const BLOCKER_CLASSIFICATIONS: readonly BlockerClassification[] = ['resolvable', 'human_blocked'];

export const ULTRAGOAL_STEERING_MUTATION_KINDS: readonly UltragoalSteeringMutationKind[] = [
  'add_subgoal',
  'split_subgoal',
  'reorder_pending',
  'revise_pending_wording',
  'mark_blocked_superseded',
  'unblock_goal',
  'annotate_ledger',
];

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
  event:
    | 'plan_created'
    | 'goal_started'
    | 'goal_resumed'
    | 'goal_completed'
    | 'goal_blocked'
    | 'goal_failed'
    | 'goal_retried'
    | 'aggregate_completed'
    | 'goal_added'
    | 'final_review_failed'
    | 'goal_review_blocked'
    | 'goal_user_blocked'
    | 'steering_accepted'
    | 'steering_rejected'
    | 'blocker_classified';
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
  goals?: Array<{ title?: string; objective: string; tokenBudget?: number }>;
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
  children?: Array<{ title?: string; objective?: string }>;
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

export class UltragoalError extends Error {}

function iso(now = new Date()): string {
  return now.toISOString();
}

export function ultragoalDir(cwd: string, planId?: string): string {
  const omcRoot = getOmcRoot(resolveSessionStateAnchor(cwd));
  if (planId) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(planId)) {
      throw new UltragoalError(`Invalid plan id: ${planId}. Allowed chars: a-z, 0-9, dot, underscore, hyphen.`);
    }
    return join(omcRoot, 'ultragoal', ULTRAGOAL_PLANS_SUBDIR, planId);
  }
  return join(omcRoot, 'ultragoal');
}

export function ultragoalBriefPath(cwd: string, planId?: string): string {
  return join(ultragoalDir(cwd, planId), ULTRAGOAL_BRIEF);
}

export function ultragoalGoalsPath(cwd: string, planId?: string): string {
  return join(ultragoalDir(cwd, planId), ULTRAGOAL_GOALS);
}

export function ultragoalLedgerPath(cwd: string, planId?: string): string {
  return join(ultragoalDir(cwd, planId), ULTRAGOAL_LEDGER);
}

/** Operator decisions (human_reward rows), next to ledger.jsonl; the ledger and goals.json never change for them. */
export function ultragoalDecisionsPath(cwd: string, planId?: string): string {
  return join(ultragoalDir(cwd, planId), ULTRAGOAL_DECISIONS);
}

/**
 * List all multi-plan IDs under .omc/ultragoal/plans/.
 * Returns an empty array when the plans/ subdir doesn't exist.
 */
export async function listUltragoalPlanIds(cwd: string): Promise<string[]> {
  const dir = join(getOmcRoot(resolveSessionStateAnchor(cwd)), 'ultragoal', ULTRAGOAL_PLANS_SUBDIR);
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .filter((entry) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Resolve which plan a CLI command should target.
 *
 *  - explicitPlanId wins.
 *  - Legacy goals.json (no planId) wins next, for backwards compat.
 *  - If exactly one multi-plan exists, that one is selected.
 *  - Otherwise throws UltragoalError with the list of candidate planIds.
 */
export async function resolveActivePlanId(cwd: string, explicitPlanId?: string): Promise<string | undefined> {
  if (explicitPlanId) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(explicitPlanId)) {
      throw new UltragoalError(`Invalid --plan-id: ${explicitPlanId}. Allowed chars: a-z, 0-9, dot, underscore, hyphen.`);
    }
    return explicitPlanId;
  }
  // Legacy single-plan takes precedence when present.
  if (existsSync(join(getOmcRoot(resolveSessionStateAnchor(cwd)), 'ultragoal', ULTRAGOAL_GOALS))) return undefined;
  const plans = await listUltragoalPlanIds(cwd);
  if (plans.length === 1) return plans[0];
  if (plans.length === 0) return undefined;
  throw new UltragoalError(
    `Multiple ultragoal plans exist; pass --plan-id <id>. Available plans: ${plans.join(', ')}`,
  );
}

/**
 * Record the plan as `plan_id` in the active ultragoal mode state of a session. The Stop hook reads that field to find the plan
 * when several exist (scripts/lib/ultragoal-plan.mjs). The sessions are tried in turn: OMC_SESSION_ID, then the session of the
 * Claude Code host that runs the Bash command (CLAUDE_CODE_SESSION_ID and its aliases, the id the hooks read from their
 * payload); the first one with an active ultragoal state is recorded. Nothing is written when neither has one. The commands
 * call it after they succeeded, so a refused command leaves the session's plan_id unchanged.
 */
export function recordSessionPlanId(cwd: string, planId: string | undefined): void {
  for (const sessionId of [resolveSessionId({ context: 'cli' }), resolveHostBashSessionId()]) {
    if (!sessionId) continue;
    const state = readModeState('ultragoal', cwd, sessionId);
    if (!state?.active) continue;
    // Only a plan directory that exists is recorded. The legacy plan (no id) clears the field, so the Stop hook never reads a
    // plan that is no longer the one the command worked on.
    const recorded = planId && existsSync(join(getOmcRoot(resolveSessionStateAnchor(cwd)), 'ultragoal', 'plans', planId)) ? planId : undefined;
    if (state.plan_id === recorded) return;
    if (!writeModeState('ultragoal', { ...state, plan_id: recorded }, cwd, sessionId)) {
      console.warn(`[ultragoal] could not record plan_id ${recorded ?? '(none)'} in the state of session ${sessionId}; the Stop hook keeps the previous plan.`);
    }
    return;
  }
}

function makePlanId(brief: string, now: Date): string {
  const ts = now.getTime();
  const firstLine = brief.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? 'plan';
  const slug = firstLine
    .toLowerCase()
    .replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '') || 'plan';
  return `${ts}-${slug}`;
}

function repoRelative(cwd: string, path: string): string {
  return relative(cwd, path).split('\\').join('/');
}

function cleanLine(line: string): string {
  return line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, '').trim();
}

function normalizeObjective(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function textMentionsUltragoalPlanArtifact(value: string | undefined): boolean {
  const normalized = (value ?? '').toLowerCase();
  return normalized.includes(ULTRAGOAL_DIR.toLowerCase())
    || normalized.includes(ULTRAGOAL_GOALS.toLowerCase())
    || normalized.includes(ULTRAGOAL_LEDGER.toLowerCase());
}

function textMentionsGoalId(value: string | undefined, goalId: string): boolean {
  return (value ?? '').toLowerCase().includes(goalId.toLowerCase());
}

function textHasCompletionValidationEvidence(value: string | undefined): boolean {
  const normalized = (value ?? '').toLowerCase();
  const hasImplementationCompletion = /\b(?:planned work|implementation|deliverables?|scope|task|work)\b/.test(normalized)
    && /\b(?:done|complete|completed|finished|shipped)\b/.test(normalized);
  const hasValidation = /\b(?:validation|verification|tests?|build|lint|review|quality gate|code-review)\b/.test(normalized)
    && /\b(?:passed|complete|completed|clean|green|approve|approved|clear)\b/.test(normalized);
  return hasImplementationCompletion && hasValidation;
}

async function snapshotObjectiveMapsToUltragoalPlan(cwd: string, snapshotObjective: string, planId?: string): Promise<boolean> {
  const actual = normalizeObjective(snapshotObjective).toLowerCase();
  if (textMentionsUltragoalPlanArtifact(actual)) return true;
  if (actual.length < 24) return false;
  try {
    const brief = normalizeObjective(await readFile(ultragoalBriefPath(cwd, planId), 'utf-8')).toLowerCase();
    if (!brief || brief.length < 24) return false;
    return brief.includes(actual) || actual.includes(brief);
  } catch {
    return false;
  }
}

async function canReconcileCompletedTaskScopedAggregateSnapshot(
  cwd: string,
  plan: UltragoalPlan,
  goal: UltragoalItem,
  snapshotObjective: string,
  evidence: string | undefined,
): Promise<boolean> {
  if (claudeGoalMode(plan) !== 'aggregate') return false;
  if (goal.status !== 'in_progress' || plan.activeGoalId !== goal.id) return false;
  if (!textMentionsUltragoalPlanArtifact(evidence)) return false;
  if (!textMentionsGoalId(evidence, goal.id)) return false;
  if (!textHasCompletionValidationEvidence(evidence)) return false;
  return snapshotObjectiveMapsToUltragoalPlan(cwd, snapshotObjective, plan.planId);
}

function assertActiveInProgressCheckpoint(plan: UltragoalPlan, goal: UltragoalItem, checkpointKind: string): void {
  if (goal.status !== 'in_progress' || plan.activeGoalId !== goal.id) {
    throw new UltragoalError(`Cannot record a ${checkpointKind} checkpoint for ${goal.id} while it is ${goal.status}; start or resume the active ultragoal before checkpointing it.`);
  }
}

function buildCompletedLegacyGoalRemediation(goal: UltragoalItem): string {
  return [
    'If the active /goal condition is a different completed legacy goal, do not repeat --status complete in this session.',
    `Record a non-terminal blocker with: omc ultragoal checkpoint --goal-id ${goal.id} --status blocked --evidence "<completed legacy Claude goal blocks setting a new /goal in this session>" --claude-goal-json "<different completed goal snapshot JSON or path>".`,
    'Then continue this ultragoal in a fresh Claude Code session in the same repo/worktree and set the intended /goal there.',
  ].join(' ');
}

function claudeGoalMode(plan: UltragoalPlan): UltragoalClaudeGoalMode {
  return plan.claudeGoalMode ?? 'per_story';
}

function isResolvedStatus(status: UltragoalStatus): boolean {
  return status === 'complete' || status === 'review_blocked';
}

function planDirRelative(planId?: string): string {
  return planId ? `${ULTRAGOAL_DIR}/${ULTRAGOAL_PLANS_SUBDIR}/${planId}` : ULTRAGOAL_DIR;
}

/** `reserve` is the number of characters a caller appends after the objective; the 4,000 limit applies to the whole text. */
function aggregateClaudeObjective(goals: readonly UltragoalItem[], planId?: string, reserve = 0): string {
  const planDir = planDirRelative(planId);
  const prefix = `Complete all ultragoal stories in ${planDir}/${ULTRAGOAL_GOALS}: `;
  const suffix = goals.map((goal) => `${goal.id} ${goal.title}`).join('; ');
  const full = `${prefix}${suffix}`;
  if (full.length <= 4000 - reserve) return full;
  const fallback = `Complete all ultragoal stories listed in ${planDir}/${ULTRAGOAL_GOALS}. Use ${planDir}/${ULTRAGOAL_LEDGER} as the durable audit trail.`;
  if (fallback.length <= 4000 - reserve) return fallback;
  throw new UltragoalError('Generated aggregate Claude /goal objective exceeds the 4,000 character limit.');
}

function goalMaxTurns(): number {
  const parsed = Number.parseInt(process.env[ULTRAGOAL_GOAL_MAX_TURNS_ENV] ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Appends the status-output proof: the /goal evaluator sees only the conversation, so the condition names the
 * line that `omc ultragoal status` prints once every story is resolved.
 */
function withProofClause(objective: string, turns: number): string {
  const turnsClause = turns > 0 ? `, or stop after ${turns} turns` : '';
  return `${objective.replace(/\.$/, '')}. Done when \`omc ultragoal status\` shown in this conversation prints the line \`${ULTRAGOAL_DONE_LINE}\`${turnsClause}.`;
}

function expectedClaudeObjective(plan: UltragoalPlan, goal: UltragoalItem): string {
  return claudeGoalMode(plan) === 'aggregate'
    ? (plan.claudeObjective ?? aggregateClaudeObjective(plan.goals, plan.planId))
    : goal.objective;
}

/** A goal the steering layer may still schedule: pending and not replaced or blocked by a steering mutation. */
function isSchedulable(goal: UltragoalItem): boolean {
  return goal.status === 'pending' && goal.steeringStatus === undefined;
}

/**
 * A goal is resolved when its status is. A goal superseded by steering is resolved when every replacement is;
 * a goal blocked by steering without a replacement is never resolved. `candidateId` is the goal being checkpointed:
 * it counts as resolved so that the last replacement can judge the run it closes.
 */
function goalResolved(plan: UltragoalPlan, goal: UltragoalItem, candidateId?: string, depth = 0): boolean {
  if (candidateId !== undefined && goal.id === candidateId) return true;
  if (goal.steeringStatus === 'blocked') return false;
  if (goal.steeringStatus === 'superseded') {
    const replacements = goal.supersededBy ?? [];
    if (replacements.length === 0 || depth > plan.goals.length) return false;
    return replacements.every((id) => {
      const replacement = plan.goals.find((candidate) => candidate.id === id);
      return replacement !== undefined && goalResolved(plan, replacement, candidateId, depth + 1);
    });
  }
  return isResolvedStatus(goal.status);
}

export function isFinalRunCompletionCandidate(plan: UltragoalPlan, goal: UltragoalItem): boolean {
  return plan.goals.every((candidate) => goalResolved(plan, candidate, goal.id));
}

export function isUltragoalDone(plan: UltragoalPlan): boolean {
  if (plan.aggregateCompletion?.status === 'complete') return true;
  if (plan.goals.length === 0) return true;
  if (plan.goals.some((goal) => goal.steeringStatus !== 'superseded' && (goal.status === 'pending' || goal.status === 'in_progress' || goal.status === 'failed'))) return false;
  if (!plan.goals.every((goal) => goalResolved(plan, goal))) return false;
  const latestNonReviewBlocked = [...plan.goals].reverse().find((goal) => goal.status !== 'review_blocked' && goal.steeringStatus !== 'superseded');
  return latestNonReviewBlocked?.status === 'complete';
}

function titleFromObjective(objective: string, fallback: string): string {
  const firstLine = objective.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? fallback;
  return firstLine.length > 72 ? `${firstLine.slice(0, 69).trimEnd()}...` : firstLine;
}

// Ceiling on goals derived from a loose list in the brief. Unset, 0 or any non-positive
// value means no ceiling. Explicit goal arguments are never limited.
const ULTRAGOAL_MAX_CANDIDATES_ENV = 'OMC_ULTRAGOAL_MAX_CANDIDATES';
const ULTRAGOAL_GOAL_MAX_TURNS_ENV = 'OMC_ULTRAGOAL_GOAL_MAX_TURNS';

function maxDerivedGoalCandidates(): number {
  const parsed = Number.parseInt(process.env[ULTRAGOAL_MAX_CANDIDATES_ENV] ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Reads a ceiling from the environment. Unset or empty gives the fallback. The value must be digits only: 0 means
 * no ceiling. Anything else (negative, fractional, hexadecimal, exponent, text) gives the fallback and one warning line.
 */
function ceilingFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim() ?? '';
  if (raw === '') return fallback;
  if (!/^\d+$/.test(raw)) {
    console.warn(`[ultragoal] ${name}=${raw} is not a non-negative integer; using ${fallback === 0 ? 'no ceiling' : fallback}.`);
    return fallback;
  }
  return Number(raw);
}

// Opt-in ceiling on goals left review_blocked by record-review-blockers, so that a review that never comes back clean
// cannot keep appending blocker goals. Unset means no ceiling; a positive value sets one; 0 means no ceiling.
const ULTRAGOAL_MAX_REVIEW_BLOCKERS_ENV = 'OMC_ULTRAGOAL_MAX_REVIEW_BLOCKERS';
const DEFAULT_MAX_REVIEW_BLOCKERS = 0;

function maxReviewBlockers(): number {
  return ceilingFromEnv(ULTRAGOAL_MAX_REVIEW_BLOCKERS_ENV, DEFAULT_MAX_REVIEW_BLOCKERS);
}

// Opt-in ceiling on goals created by steering (add_subgoal, split children, mark-blocked replacements), so that
// steering cannot grow a plan without end. Unset means no ceiling; a positive value sets one; 0 means no ceiling.
const ULTRAGOAL_MAX_STEER_GOALS_ENV = 'OMC_ULTRAGOAL_MAX_STEER_GOALS';
const DEFAULT_MAX_STEER_GOALS = 0;

function maxSteerGoals(): number {
  return ceilingFromEnv(ULTRAGOAL_MAX_STEER_GOALS_ENV, DEFAULT_MAX_STEER_GOALS);
}

export function deriveGoalCandidates(brief: string): Array<{ title: string; objective: string }> {
  const lines = brief.split(/\r?\n/);
  const bulletGoals = lines
    .map((line) => ({ original: line, cleaned: cleanLine(line) }))
    .filter(({ cleaned }) => cleaned.length > 0 && cleaned.length <= 1200)
    .filter(({ original }) => /^\s*(?:[-*+]\s+|\d+[.)]\s+)/.test(original))
    .filter(({ cleaned }, index, bullets) => bullets.findIndex((candidate) => candidate.cleaned === cleaned) === index)
    .map(({ cleaned }) => cleaned);

  const objectives = bulletGoals.length > 0
    ? bulletGoals
    : brief
      .split(/\n\s*\n/)
      .map((paragraph) => paragraph.trim())
      .filter((paragraph) => paragraph.length > 0 && !paragraph.startsWith('#'));

  const selected = objectives.length > 0 ? objectives : [brief.trim() || 'Complete the requested project objective.'];
  const maxCandidates = maxDerivedGoalCandidates();
  if (maxCandidates > 0 && selected.length > maxCandidates) {
    throw new UltragoalError(
      `The brief yields ${selected.length} goal candidates, above the ${maxCandidates} allowed by ${ULTRAGOAL_MAX_CANDIDATES_ENV}. `
      + 'Pass each goal explicitly with the repeatable --goal <title::objective> option, or narrow the brief.',
    );
  }
  return selected.map((objective, index) => ({
    title: titleFromObjective(objective, `Goal ${index + 1}`),
    objective,
  }));
}

function normalizeGoalId(title: string, index: number): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
    .replace(/-+$/g, '');
  return `G${String(index + 1).padStart(3, '0')}${slug ? `-${slug}` : ''}`;
}

async function appendLedger(cwd: string, entry: UltragoalLedgerEntry, planId?: string): Promise<void> {
  await mkdir(ultragoalDir(cwd, planId), { recursive: true });
  const path = ultragoalLedgerPath(cwd, planId);
  await appendFile(path, `${JSON.stringify(entry)}\n`);
}

export async function readUltragoalPlan(cwd: string, planId?: string): Promise<UltragoalPlan> {
  const path = ultragoalGoalsPath(cwd, planId);
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch {
    const hint = planId
      ? `Pass --plan-id ${planId} to a previously-created plan, or run \`omc ultragoal create-goals --plan-id ${planId} ...\`.`
      : 'Run `omc ultragoal create-goals ...` first.';
    throw new UltragoalError(`No ultragoal plan found at ${repoRelative(cwd, path)}. ${hint}`);
  }
  const parsed = JSON.parse(raw) as UltragoalPlan;
  if (parsed.version !== 1 || !Array.isArray(parsed.goals)) {
    throw new UltragoalError(`Invalid ultragoal plan at ${repoRelative(cwd, path)}.`);
  }
  // Hydrate planId on the plan from the resolved location for downstream
  // path computations (so callers don't need to pass planId again).
  // The resolved location wins over a planId stored in goals.json, so writes stay in the plan they were read from.
  parsed.planId = planId;
  return parsed;
}

async function writePlan(cwd: string, plan: UltragoalPlan): Promise<void> {
  // The plan is written to a unique temporary file in the same directory and renamed into place,
  // so an interrupted write never leaves a truncated goals.json; a failed write removes its temporary file.
  // The permissions of an existing goals.json carry over to the new file, and the temporary file is created with them
  // (the plan is never in a file readable by more users than the one it replaces); without one the default mode applies.
  plan.resolved = isUltragoalDone(plan);
  const goalsPath = ultragoalGoalsPath(cwd, plan.planId);
  const tmpPath = `${goalsPath}.tmp.${process.pid}.${randomUUID()}`;
  await mkdir(ultragoalDir(cwd, plan.planId), { recursive: true });
  const existing = await stat(goalsPath).catch(() => null);
  const mode = existing ? existing.mode & 0o777 : undefined;
  try {
    await writeFile(tmpPath, `${JSON.stringify(plan, null, 2)}\n`, mode === undefined ? { flag: 'wx' } : { flag: 'wx', mode });
    // The umask can narrow the creation mode of a wider file (0o664 under 0o022): restore the exact mode before the rename.
    if (mode !== undefined) await chmod(tmpPath, mode);
    await rename(tmpPath, goalsPath);
  } catch (error) {
    await rm(tmpPath, { force: true });
    throw error;
  }
}

export async function createUltragoalPlan(cwd: string, options: CreateUltragoalOptions): Promise<UltragoalPlan> {
  if (options.planId && options.autoPlanId) {
    throw new UltragoalError('Pass either --plan-id or --auto-plan-id, not both.');
  }
  const now = iso(options.now);
  const nowDate = options.now ?? new Date();
  const planId = options.planId ?? (options.autoPlanId ? makePlanId(options.brief, nowDate) : undefined);
  if (planId && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(planId)) {
    throw new UltragoalError(`Invalid plan id: ${planId}. Allowed chars: a-z, 0-9, dot, underscore, hyphen.`);
  }

  if (!options.force && existsSync(ultragoalGoalsPath(cwd, planId))) {
    const label = planId
      ? `${ULTRAGOAL_DIR}/${ULTRAGOAL_PLANS_SUBDIR}/${planId}/${ULTRAGOAL_GOALS}`
      : `${ULTRAGOAL_DIR}/${ULTRAGOAL_GOALS}`;
    throw new UltragoalError(`Refusing to overwrite existing ${label}; pass --force to recreate it.`);
  }
  const sourceGoals: Array<{ title?: string; objective: string; tokenBudget?: number }> = options.goals?.length
    ? options.goals
    : deriveGoalCandidates(options.brief);
  const candidates = sourceGoals
    .map((goal, index): UltragoalItem => ({
      id: normalizeGoalId(goal.title ?? titleFromObjective(goal.objective, `Goal ${index + 1}`), index),
      title: goal.title ?? titleFromObjective(goal.objective, `Goal ${index + 1}`),
      objective: goal.objective.trim(),
      status: 'pending',
      tokenBudget: goal.tokenBudget,
      attempt: 0,
      createdAt: now,
      updatedAt: now,
    }));

  const planDir = planDirRelative(planId);
  const plan: UltragoalPlan = {
    version: 1,
    ...(planId ? { planId } : {}),
    createdAt: now,
    updatedAt: now,
    briefPath: `${planDir}/${ULTRAGOAL_BRIEF}`,
    goalsPath: `${planDir}/${ULTRAGOAL_GOALS}`,
    ledgerPath: `${planDir}/${ULTRAGOAL_LEDGER}`,
    claudeGoalMode: options.claudeGoalMode ?? 'aggregate',
    goals: candidates,
  };
  if (plan.claudeGoalMode === 'aggregate') {
    const turns = goalMaxTurns();
    const proofReserve = withProofClause('', turns).length;
    plan.claudeObjective = withProofClause(aggregateClaudeObjective(candidates, planId, proofReserve), turns);
    plan.claudeObjectiveProof = 'status-output';
  }

  await mkdir(ultragoalDir(cwd, planId), { recursive: true });
  await writeFile(ultragoalBriefPath(cwd, planId), options.brief.endsWith('\n') ? options.brief : `${options.brief}\n`);
  await writePlan(cwd, plan);
  await writeFile(ultragoalLedgerPath(cwd, planId), '');
  await appendLedger(cwd, { ts: now, event: 'plan_created', message: `${candidates.length} goal(s) created` }, planId);
  return plan;
}

export function summarizeUltragoalPlan(plan: UltragoalPlan): { total: number; pending: number; inProgress: number; complete: number; failed: number; reviewBlocked: number; superseded: number; steeringBlocked: number; aggregateComplete: boolean; activeGoalId?: string } {
  return {
    total: plan.goals.length,
    pending: plan.goals.filter((goal) => goal.status === 'pending').length,
    inProgress: plan.goals.filter((goal) => goal.status === 'in_progress').length,
    complete: plan.goals.filter((goal) => goal.status === 'complete').length,
    failed: plan.goals.filter((goal) => goal.status === 'failed').length,
    reviewBlocked: plan.goals.filter((goal) => goal.status === 'review_blocked').length,
    superseded: plan.goals.filter((goal) => goal.steeringStatus === 'superseded').length,
    steeringBlocked: plan.goals.filter((goal) => goal.steeringStatus === 'blocked').length,
    aggregateComplete: plan.aggregateCompletion?.status === 'complete',
    activeGoalId: plan.activeGoalId,
  };
}

function assertNonEmpty(value: string | undefined, label: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new UltragoalError(`Missing ${label}.`);
  return trimmed;
}

const REFUSE_APPEND_AFTER_AGGREGATE_ENV = 'OMC_ULTRAGOAL_REFUSE_APPEND_AFTER_AGGREGATE';

function appendGoalToPlan(plan: UltragoalPlan, options: AddUltragoalGoalOptions, now: string): UltragoalItem {
  // Opt-in: by default a goal is appended to a plan already complete through aggregate reconciliation, as on dev.
  if (plan.aggregateCompletion?.status === 'complete' && process.env[REFUSE_APPEND_AFTER_AGGREGATE_ENV] === '1') {
    throw new UltragoalError('Cannot add an ultragoal to a plan already complete through aggregate Claude /goal reconciliation.');
  }
  const title = assertNonEmpty(options.title, '--title');
  const objective = assertNonEmpty(options.objective, '--objective');
  const goal: UltragoalItem = {
    id: normalizeGoalId(title, plan.goals.length),
    title,
    objective,
    status: 'pending',
    attempt: 0,
    createdAt: now,
    updatedAt: now,
    evidence: options.evidence,
  };
  plan.goals.push(goal);
  plan.updatedAt = now;
  return goal;
}

export async function addUltragoalGoal(cwd: string, options: AddUltragoalGoalOptions): Promise<{ plan: UltragoalPlan; goal: UltragoalItem }> {
  const plan = await readUltragoalPlan(cwd, options.planId);
  const now = iso(options.now);
  const goal = appendGoalToPlan(plan, options, now);
  await writePlan(cwd, plan);
  await appendLedger(cwd, {
    ts: now,
    event: 'goal_added',
    goalId: goal.id,
    status: goal.status,
    evidence: options.evidence,
    message: goal.title,
  }, plan.planId);
  return { plan, goal };
}

function validateQualityGate(value: unknown): UltragoalQualityGate {
  if (!value || typeof value !== 'object') {
    throw new UltragoalError('Final ultragoal completion requires --quality-gate-json with ai-slop-cleaner, verification, and code-review evidence.');
  }
  const gate = value as Partial<UltragoalQualityGate>;
  const cleaner = gate.aiSlopCleaner;
  const verification = gate.verification;
  const review = gate.codeReview;
  if (!cleaner || typeof cleaner !== 'object') throw new UltragoalError('Final quality gate is missing aiSlopCleaner evidence.');
  if (cleaner.status !== 'passed') {
    throw new UltragoalError('Final quality gate requires aiSlopCleaner.status="passed"; run ai-slop-cleaner even when it is a no-op.');
  }
  assertNonEmpty(cleaner.evidence, 'aiSlopCleaner.evidence');
  if (!verification || typeof verification !== 'object') throw new UltragoalError('Final quality gate is missing verification evidence.');
  if (verification.status !== 'passed') throw new UltragoalError('Final quality gate requires verification.status="passed".');
  if (!Array.isArray(verification.commands) || verification.commands.length === 0 || verification.commands.some((command) => typeof command !== 'string' || command.trim() === '')) {
    throw new UltragoalError('Final quality gate requires non-empty verification.commands.');
  }
  assertNonEmpty(verification.evidence, 'verification.evidence');
  if (!review || typeof review !== 'object') throw new UltragoalError('Final quality gate is missing codeReview evidence.');
  if (review.recommendation !== 'APPROVE') {
    throw new UltragoalError('Final code-review must be clean: codeReview.recommendation must be APPROVE; use record-review-blockers for COMMENT or REQUEST CHANGES.');
  }
  if (review.architectStatus !== 'CLEAR') {
    throw new UltragoalError('Final code-review must be clean: codeReview.architectStatus must be CLEAR; use record-review-blockers for WATCH or BLOCK.');
  }
  assertNonEmpty(review.evidence, 'codeReview.evidence');
  return gate as UltragoalQualityGate;
}

// The packet written when a start is refused as stale: the basis the caller gave, the current basis and packet.
const HORIZON_RECOVERY = 'horizon-recovery.json';

/**
 * The session the quota packet is named with. The hooks name the quota cache with the host's session, so the host's session of this Bash command
 * comes first (CLAUDE_CODE_SESSION_ID), then OMC_SESSION_ID: a shell that exports a different OMC_SESSION_ID must not change the packet read.
 */
export function horizonSessionId(): string {
  return resolveHostBashSessionId() ?? resolveSessionId({ context: 'cli' }) ?? '';
}

// The horizon reads the goals of the legacy layout (.omc/ultragoal/goals.json) and the session's quota state, so the packet is the one the hooks computed.
async function assertCurrentHorizonBasis(cwd: string, basis: string): Promise<void> {
  const sessionId = horizonSessionId();
  const horizon = currentHorizon({ omcRoot: getOmcRoot(resolveSessionStateAnchor(cwd)), sessionId });
  if (horizon?.basis === basis) return;
  const recoveryPath = join(ultragoalDir(cwd), HORIZON_RECOVERY);
  await mkdir(ultragoalDir(cwd), { recursive: true });
  await writeFile(recoveryPath, `${JSON.stringify({
    givenBasis: basis,
    basis: horizon?.basis ?? null,
    packet: horizon?.text ?? null,
    writtenAt: new Date().toISOString(),
  }, null, 2)}\n`);
  throw new UltragoalError(`stale_basis: the quota horizon basis is ${horizon?.basis ?? 'none'}, not ${basis}. The current packet is in ${repoRelative(cwd, recoveryPath)}.`);
}

export async function startNextUltragoal(cwd: string, options: StartNextOptions = {}): Promise<{ plan: UltragoalPlan; goal: UltragoalItem | null; resumed: boolean; done: boolean }> {
  const plan = await readUltragoalPlan(cwd, options.planId);
  // The basis covers the legacy goals only: a plan of --plan-id is not what the packet describes, so a basis cannot be checked against it.
  if (options.basis !== undefined && options.planId !== undefined) {
    throw new UltragoalError('--basis checks the legacy ultragoal layout only; start the plan without --basis or --plan-id.');
  }
  if (options.basis !== undefined) await assertCurrentHorizonBasis(cwd, options.basis);
  const now = iso(options.now);
  const named = options.goalId ? plan.goals.find((goal) => goal.id === options.goalId) : undefined;
  if (options.goalId && !named) throw new UltragoalError(`Unknown ultragoal id: ${options.goalId}`);
  if (named?.status === 'complete') throw new UltragoalError(`Cannot start ultragoal ${named.id}: it is already complete.`);
  if (named?.status === 'review_blocked') throw new UltragoalError(`Cannot start ultragoal ${named.id}: it is review-blocked.`);
  if (named?.steeringStatus) throw new UltragoalError(`Cannot start ultragoal ${named.id}: steering has ${named.steeringStatus} it.`);
  if (plan.aggregateCompletion?.status === 'complete') return { plan, goal: null, resumed: false, done: true };
  const existing = plan.goals.find((goal) => goal.status === 'in_progress');
  if (existing) {
    if (options.goalId && options.goalId !== existing.id) {
      throw new UltragoalError(`Cannot start ultragoal ${options.goalId}: active goal ${existing.id} is already in progress.`);
    }
    await appendLedger(cwd, { ts: now, event: 'goal_resumed', goalId: existing.id, status: existing.status, message: 'Resuming active ultragoal' }, plan.planId);
    return { plan, goal: existing, resumed: true, done: false };
  }

  let next: UltragoalItem | undefined;
  if (options.goalId) {
    next = named;
    if (!next) throw new UltragoalError(`Unknown ultragoal id: ${options.goalId}`);
    if (next.status === 'failed' && !options.retryFailed) {
      throw new UltragoalError(`Cannot start failed ultragoal ${next.id} without --retry-failed.`);
    }
    if (next.status !== 'pending' && next.status !== 'failed') {
      throw new UltragoalError(`Cannot start ultragoal ${next.id} while it is ${next.status}.`);
    }
  } else {
    next = plan.goals.find(isSchedulable);
    if (!next && options.retryFailed) next = plan.goals.find((goal) => goal.status === 'failed');
  }
  if (next?.status === 'failed') {
    await appendLedger(cwd, { ts: now, event: 'goal_retried', goalId: next.id, status: 'pending', message: next.failureReason }, plan.planId);
  }
  if (!next) return { plan, goal: null, resumed: false, done: isUltragoalDone(plan) };

  next.status = 'in_progress';
  next.attempt += 1;
  next.startedAt = now;
  next.failedAt = undefined;
  next.failureReason = undefined;
  next.updatedAt = now;
  plan.activeGoalId = next.id;
  plan.updatedAt = now;
  await writePlan(cwd, plan);
  await appendLedger(cwd, { ts: now, event: 'goal_started', goalId: next.id, status: next.status, message: `Attempt ${next.attempt}` }, plan.planId);
  return { plan, goal: next, resumed: false, done: false };
}

const STRICT_GATE_ENV = 'OMC_ULTRAGOAL_STRICT_GATE';
const STRICT_REVIEWERS_ENV = 'OMC_ULTRAGOAL_STRICT_REVIEWERS';
const BOUNDARY_REVIEW_ENV = 'OMC_ULTRAGOAL_BOUNDARY_REVIEW';

/** The verdict each reviewer role's record must carry. */
const REVIEWER_VERDICTS: ReadonlyMap<string, string> = new Map([
  ['code-reviewer', 'APPROVE'],
  ['architect', 'CLEAR'],
  ['critic', 'APPROVE'],
]);
const DEFAULT_STRICT_REVIEWERS = 'code-reviewer,architect';

/**
 * Reviews the strict gate needs: the role, and the verdict its record must carry. OMC_ULTRAGOAL_STRICT_REVIEWERS
 * lists the roles, comma-separated, and replaces the default (code-reviewer and architect): `critic` alone requires only the
 * critic. A value that names no role is refused, since it would require no review at all.
 */
export function requiredReviews(): Array<{ role: string; verdict: string }> {
  const listed = (process.env[STRICT_REVIEWERS_ENV]?.trim() || DEFAULT_STRICT_REVIEWERS)
    .split(',')
    .map((role) => role.trim())
    .filter(Boolean);
  if (listed.length === 0) {
    throw new UltragoalError(`${STRICT_REVIEWERS_ENV} names no reviewer; expected a comma-separated list of code-reviewer, architect or critic.`);
  }
  return listed.map((role) => {
    const verdict = REVIEWER_VERDICTS.get(role);
    if (verdict === undefined) {
      throw new UltragoalError(`${STRICT_REVIEWERS_ENV} names ${role}; expected code-reviewer, architect or critic.`);
    }
    return { role, verdict };
  });
}

export function strictGateFromEnv(): boolean {
  return process.env[STRICT_GATE_ENV] === '1';
}

/** Boundary review (OMC_ULTRAGOAL_BOUNDARY_REVIEW=1): every complete checkpoint, not only the final one, needs bound reviewer records. */
export function boundaryReviewFromEnv(): boolean {
  return process.env[BOUNDARY_REVIEW_ENV] === '1';
}

/**
 * A record counts for the tree when it is valid, carries the verdict, names the same head and dirty hash,
 * and its agent is still tracked as completed with the same type.
 */
function isBoundReviewRecord(cwd: string, record: ReviewRecord, tree: TreeBinding, role: string, verdict: string): boolean {
  if (!record.valid || record.verdict !== verdict || record.head !== tree.head || record.dirtyHash !== tree.dirtyHash) return false;
  if (roleOfAgentType(record.agent_type) !== role) return false;
  return readTrackingState(cwd, record.session_id).agents.some((agent) =>
    agent.agent_id === record.agent_id && agent.agent_type === record.agent_type && agent.status === 'completed');
}

function assertReviewRecordsBound(cwd: string, tree: TreeBinding): void {
  if (tree.dirtyHash === null) {
    throw new UltragoalError('Strict final gate: commit first. The tree cannot be bound to a review outside git or when git does not answer in time.');
  }
  const records = readReviewRecords(cwd);
  const missing = requiredReviews().filter(({ role, verdict }) =>
    !records.some((record) => isBoundReviewRecord(cwd, record, tree, role, verdict)));
  if (missing.length === 0) return;
  const roles = missing.map(({ role, verdict }) => `${role} (${verdict})`).join(' and ');
  throw new UltragoalError(
    `Strict final gate: no valid review record for ${roles} at HEAD ${tree.head} and the current tree. `
    + 'The SubagentStop hook writes these records when the reviewer agent stops; OMC_SKIP_HOOKS=subagent-stop and DISABLE_OMC=1 disable it. '
    + 'If the review found blockers, use record-review-blockers. Each reviewer ends its reply with the verdict section of its role.',
  );
}

// The lanes the working tree touches against its base. Undefined (every laned command counts) when the plan cannot tell
// which lanes apply: no base can be resolved, the base counts no commit, or no path changed.
function checkpointLanes(cwd: string): ValidationLane[] | undefined {
  try {
    const plan = buildValidationPlan(cwd, {});
    return plan.note === undefined && plan.paths.length > 0 ? plan.lanes : undefined;
  } catch {
    return undefined;
  }
}

function assertFinalizeReceipts(cwd: string): void {
  let commands;
  try {
    commands = readProjectFinalizeSection(cwd)?.commands;
  } catch (error) {
    throw new UltragoalError(`Final completion needs a readable finalize config: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(commands) || commands.length === 0) return;
  const lanes: string[] | undefined = checkpointLanes(cwd);
  // Lanes that select no command would pass with no receipt at all, so the completion is refused instead.
  if (lanes !== undefined && !commands.some((command: { lane?: string | null }) => command.lane == null || lanes.includes(command.lane))) {
    throw new UltragoalError(`Final completion needs a finalize command for the lanes ${lanes.join(', ')}: no command in the finalize section covers them. Add a command without a lane, or one for these lanes, to the finalize section of .claude/omc.jsonc.`);
  }
  const missing = missingCommandReceipts(repoState(cwd, getOmcRoot(resolveSessionStateAnchor(cwd))), commands, lanes) as Array<{ reason: string }>;
  if (missing.length === 0) return;
  throw new UltragoalError(`Final completion needs finalize receipts for HEAD: ${missing.map((entry) => entry.reason).join('; ')}. Run omc finalize run.`);
}

export async function checkpointUltragoal(cwd: string, options: CheckpointOptions): Promise<UltragoalPlan> {
  const plan = await readUltragoalPlan(cwd, options.planId);
  const goal = plan.goals.find((candidate) => candidate.id === options.goalId);
  if (!goal) throw new UltragoalError(`Unknown ultragoal id: ${options.goalId}`);
  const now = iso(options.now);
  if (options.status === 'blocked') {
    assertActiveInProgressCheckpoint(plan, goal, 'blocked');
    const snapshot = options.claudeGoal === undefined ? null : parseClaudeGoalSnapshot(options.claudeGoal);
    if (!snapshot?.available) {
      throw new UltragoalError('Blocked ultragoal checkpoints require a Claude /goal snapshot for the completed legacy goal that blocked a new /goal directive; pass --claude-goal-json.');
    }
    if (snapshot.status !== 'complete') {
      throw new UltragoalError(`Cannot record a blocked ultragoal checkpoint while the existing Claude /goal is ${snapshot.status ?? 'unknown'}; strict objective mismatch protection remains required for active or incomplete goals.`);
    }
    if (!snapshot.objective) {
      throw new UltragoalError('Blocked ultragoal checkpoint Claude snapshot is missing objective text.');
    }
    if (normalizeObjective(snapshot.objective) === normalizeObjective(expectedClaudeObjective(plan, goal))) {
      throw new UltragoalError('Blocked ultragoal checkpoint is only for a different completed legacy Claude goal; complete this ultragoal with --status complete after its audit passes.');
    }
    goal.updatedAt = now;
    plan.activeGoalId = goal.id;
    plan.updatedAt = now;
    await writePlan(cwd, plan);
    await appendLedger(cwd, {
      ts: now,
      event: 'goal_blocked',
      goalId: goal.id,
      status: goal.status,
      evidence: options.evidence,
      claudeGoal: options.claudeGoal,
    }, plan.planId);
    return plan;
  }
  if (options.status === 'failed') {
    assertActiveInProgressCheckpoint(plan, goal, 'failed');
  }
  const finalRunCheckpoint = isFinalRunCompletionCandidate(plan, goal);
  const statusOutputProof = plan.claudeObjectiveProof === 'status-output';
  // Every final candidate validates the quality gate, also when allowActiveFinalClaudeGoal lets the /goal still be active.
  const finalGateCheckpoint = options.status === 'complete' && finalRunCheckpoint;
  let aggregateCompletion: UltragoalAggregateCompletion | undefined;
  if (options.status === 'complete') {
    assertActiveInProgressCheckpoint(plan, goal, 'complete');
    const expectedObjective = expectedClaudeObjective(plan, goal);
    const aggregateMode = claudeGoalMode(plan) === 'aggregate';
    const requireCompleteSnapshot = aggregateMode && finalRunCheckpoint && !statusOutputProof && !options.allowActiveFinalClaudeGoal;
    const snapshot = options.claudeGoal === undefined ? null : parseClaudeGoalSnapshot(options.claudeGoal);
    const reconciliation = reconcileClaudeGoalSnapshot(
      snapshot,
      {
        expectedObjective,
        allowedStatuses: aggregateMode
          ? (finalRunCheckpoint && statusOutputProof ? ['active', 'complete'] : (requireCompleteSnapshot ? ['complete'] : ['active']))
          : ['complete'],
        requireSnapshot: true,
        requireComplete: !aggregateMode || requireCompleteSnapshot,
      },
    );
    if (!reconciliation.ok) {
      const completedTaskScopedAggregateSnapshot = snapshot?.available
        && snapshot.status === 'complete'
        && Boolean(snapshot.objective)
        && normalizeObjective(snapshot.objective ?? '') !== normalizeObjective(expectedObjective)
        && await canReconcileCompletedTaskScopedAggregateSnapshot(cwd, plan, goal, snapshot.objective ?? '', options.evidence);
      if (completedTaskScopedAggregateSnapshot) {
        aggregateCompletion = {
          status: 'complete',
          completedAt: now,
          evidence: assertNonEmpty(options.evidence, '--evidence'),
          claudeGoal: options.claudeGoal,
        };
      } else {
        const taskScopedRequirement = aggregateMode && snapshot?.status === 'complete' && Boolean(snapshot.objective)
          ? ' Completed task-scoped aggregate reconciliation requires the checkpoint goal to be the active in-progress OMC goal, evidence that names that active OMC goal id, names .omc/ultragoal/goals.json or ledger.jsonl, includes completed implementation plus validation/review evidence, and a Claude /goal objective that maps to the ultragoal brief/artifact.'
          : '';
        const remediation = reconciliation.snapshot.available
          && reconciliation.snapshot.status === 'complete'
          && Boolean(reconciliation.snapshot.objective)
          && normalizeObjective(reconciliation.snapshot.objective ?? '') !== normalizeObjective(expectedObjective)
          ? ` ${buildCompletedLegacyGoalRemediation(goal)}`
          : '';
        throw new UltragoalError(`${formatClaudeGoalReconciliation(reconciliation)}${taskScopedRequirement}${remediation}`);
      }
    }
    if (finalGateCheckpoint) goal.evidence = options.evidence;
  }
  // With the finalize switch on, a final story or an aggregate completion needs its finalize commands to have valid receipts for HEAD.
  if (options.status === 'complete' && (finalRunCheckpoint || aggregateCompletion !== undefined) && process.env.OMC_FINALIZE === '1') assertFinalizeReceipts(cwd);
  const qualityGate = options.status === 'complete' && (aggregateCompletion !== undefined || finalGateCheckpoint)
    ? validateQualityGate(options.qualityGate)
    : undefined;
  // The final gate is bound to the tree it judges; the strict gate refuses without reviews bound to that tree.
  // The boundary review binds every complete checkpoint the same way, so a middle goal cannot pass unreviewed.
  const boundaryReview = options.status === 'complete' && boundaryReviewFromEnv();
  const boundTo = qualityGate === undefined && !boundaryReview ? undefined : currentTreeBinding(cwd, TREE_BINDING_BUDGET_MS);
  if (boundTo && (options.strict === true || strictGateFromEnv() || boundaryReview)) assertReviewRecordsBound(cwd, boundTo);
  // A clean final review (validateQualityGate requires APPROVE and CLEAR) is a review receipt for HEAD.
  if (qualityGate !== undefined && process.env.OMC_FINALIZE === '1') {
    const state = repoState(cwd, getOmcRoot(resolveSessionStateAnchor(cwd)));
    if (state.head) recordReview(state.dir, { head: state.head, verdict: 'APPROVE', evidence: options.evidence, source: 'ultragoal-checkpoint' });
  }
  if (aggregateCompletion) {
    plan.aggregateCompletion = aggregateCompletion;
    if (plan.activeGoalId === goal.id) delete plan.activeGoalId;
    plan.updatedAt = now;
    await writePlan(cwd, plan);
    await appendLedger(cwd, {
      ts: now,
      event: 'aggregate_completed',
      goalId: goal.id,
      status: goal.status,
      evidence: options.evidence,
      claudeGoal: options.claudeGoal,
      qualityGate,
      boundTo,
      message: 'Aggregate ultragoal plan completed via task-scoped Claude /goal snapshot; microgoal ledger progress remains independent.',
    }, plan.planId);
    return plan;
  }
  goal.status = options.status;
  goal.updatedAt = now;
  if (options.status === 'complete') {
    goal.completedAt = now;
    goal.evidence = options.evidence;
    goal.failureReason = undefined;
    goal.failedAt = undefined;
    if (plan.activeGoalId === goal.id) delete plan.activeGoalId;
  } else {
    goal.failedAt = now;
    goal.failureReason = options.evidence;
    if (plan.activeGoalId === goal.id) delete plan.activeGoalId;
  }
  plan.updatedAt = now;
  await writePlan(cwd, plan);
  await appendLedger(cwd, {
    ts: now,
    event: options.status === 'complete' ? 'goal_completed' : 'goal_failed',
    goalId: goal.id,
    status: goal.status,
    evidence: options.evidence,
    claudeGoal: options.claudeGoal,
    qualityGate,
    boundTo,
  }, plan.planId);
  return plan;
}

function isKnownSteeringKind(kind: string): kind is UltragoalSteeringMutationKind {
  return ULTRAGOAL_STEERING_MUTATION_KINDS.includes(kind as UltragoalSteeringMutationKind);
}

function steeringRejections(plan: UltragoalPlan, options: SteerUltragoalOptions): string[] {
  const reasons: string[] = [];
  const kind = options.kind;
  if (!isKnownSteeringKind(kind)) {
    reasons.push(`Invalid steering kind: ${kind}; expected one of ${ULTRAGOAL_STEERING_MUTATION_KINDS.join(', ')}.`);
  }
  if (!options.evidence?.trim()) reasons.push('Steering requires non-empty --evidence.');
  if (!options.rationale?.trim()) reasons.push('Steering requires a non-empty --rationale.');
  if (plan.aggregateCompletion?.status === 'complete') reasons.push('Cannot steer an already completed aggregate ultragoal plan.');
  const children = options.children ?? [];
  if (children.some((child) => !child.title?.trim() || !child.objective?.trim())) {
    reasons.push('Replacement goals require a title and an objective.');
  }
  const target = options.goalId ? plan.goals.find((goal) => goal.id === options.goalId) : undefined;
  const requiresPendingTarget = kind === 'split_subgoal' || kind === 'mark_blocked_superseded' || kind === 'revise_pending_wording';
  if (requiresPendingTarget) {
    if (!target) reasons.push(`Unknown ultragoal id: ${options.goalId ?? '<missing --goal-id>'}.`);
    else if (!isSchedulable(target)) reasons.push(`${kind} can only target a pending goal; ${target.id} is ${target.steeringStatus ?? target.status}.`);
  }
  if (kind === 'unblock_goal') {
    if (!target) reasons.push(`Unknown ultragoal id: ${options.goalId ?? '<missing --goal-id>'}.`);
    else if (target.steeringStatus !== 'blocked') reasons.push(`unblock_goal can only target a goal blocked by steering; ${target.id} is ${target.steeringStatus ?? target.status}.`);
  }
  if (kind === 'add_subgoal') {
    if (!options.title?.trim()) reasons.push('add_subgoal requires --title.');
    if (!options.objective?.trim()) reasons.push('add_subgoal requires --objective.');
  }
  if (kind === 'split_subgoal' && children.length === 0) reasons.push('split_subgoal requires at least one --child.');
  if (kind === 'revise_pending_wording' && !options.title?.trim() && !options.objective?.trim()) {
    reasons.push('revise_pending_wording requires --title or --objective.');
  }
  if (kind === 'reorder_pending') {
    const order = options.order ?? [];
    if (order.length === 0) reasons.push('reorder_pending requires --order with at least one goal id.');
    if (new Set(order).size !== order.length) reasons.push('reorder_pending order repeats a goal id.');
    for (const id of order) {
      const goal = plan.goals.find((candidate) => candidate.id === id);
      if (!goal) reasons.push(`Unknown ultragoal id: ${id}.`);
      else if (!isSchedulable(goal)) reasons.push(`reorder_pending can only order pending goals; ${id} is ${goal.steeringStatus ?? goal.status}.`);
    }
  }
  return reasons;
}

/**
 * Adds replacement goals for `target` and schedules them where it was. The target keeps its pending status and
 * gets only a steeringStatus; without replacements it is blocked and keeps the plan open.
 */
function applyReplacements(plan: UltragoalPlan, target: UltragoalItem, children: Array<{ title?: string; objective?: string }>, options: SteerUltragoalOptions, now: string): void {
  const replacements = children.map((child) => appendGoalToPlan(plan, {
    title: child.title ?? '',
    objective: child.objective ?? '',
    evidence: options.evidence,
    now: options.now,
  }, now));
  for (const replacement of replacements) {
    replacement.supersedes = [target.id];
    replacement.createdBySteer = true;
  }
  const replacementIds = new Set(replacements.map((replacement) => replacement.id));
  const others = plan.goals.filter((goal) => !replacementIds.has(goal.id));
  others.splice(others.findIndex((goal) => goal.id === target.id) + 1, 0, ...replacements);
  plan.goals = others;
  if (replacements.length === 0) {
    target.steeringStatus = 'blocked';
  } else {
    target.steeringStatus = 'superseded';
    target.supersededBy = replacements.map((replacement) => replacement.id);
  }
}

/** Gives the pending goals the requested order: listed goals fill the pending slots first, the others keep their order. */
function applyPendingOrder(plan: UltragoalPlan, order: string[]): void {
  const slots = plan.goals.flatMap((goal, index) => (isSchedulable(goal) ? [index] : []));
  const byId = new Map(plan.goals.map((goal) => [goal.id, goal] as const));
  const listed = order.map((id) => byId.get(id)).filter((goal): goal is UltragoalItem => goal !== undefined);
  const listedIds = new Set(order);
  const sequence = [...listed, ...slots.map((index) => plan.goals[index]).filter((goal): goal is UltragoalItem => goal !== undefined && !listedIds.has(goal.id))];
  slots.forEach((slot, position) => {
    const goal = sequence[position];
    if (goal) plan.goals[slot] = goal;
  });
}

/**
 * Mutates the plan through a steering proposal. A proposal without evidence or rationale, or one that
 * does not fit the plan, changes nothing and leaves a steering_rejected entry in the ledger.
 */
export async function steerUltragoal(cwd: string, options: SteerUltragoalOptions): Promise<SteerUltragoalResult> {
  const plan = await readUltragoalPlan(cwd, options.planId);
  const now = iso(options.now);
  const reasons = steeringRejections(plan, options);
  if (reasons.length > 0) {
    await appendLedger(cwd, {
      ts: now,
      event: 'steering_rejected',
      steeringKind: options.kind as UltragoalSteeringMutationKind,
      evidence: options.evidence,
      message: reasons.join(' '),
    }, plan.planId);
    return { plan, accepted: false, reasons };
  }
  const kind = options.kind as UltragoalSteeringMutationKind;
  const target = options.goalId ? plan.goals.find((goal) => goal.id === options.goalId) : undefined;
  const children = options.children ?? [];
  const addedGoals = kind === 'add_subgoal' ? 1 : (kind === 'split_subgoal' || kind === 'mark_blocked_superseded' ? children.length : 0);
  const ceiling = maxSteerGoals();
  const steered = plan.goals.filter((goal) => goal.createdBySteer).length;
  if (addedGoals > 0 && ceiling > 0 && steered + addedGoals > ceiling) {
    const reason = `Cannot add ${addedGoals} steering goal(s): ${steered} goals were already created by steering and the ceiling is ${ULTRAGOAL_MAX_STEER_GOALS_ENV}=${ceiling}. Hand the remaining decision to the user instead of steering further.`;
    // Refused like every other steer: the plan is unchanged and the ledger keeps the steering_rejected row.
    await appendLedger(cwd, { ts: now, event: 'steering_rejected', steeringKind: kind, evidence: options.evidence, message: reason }, plan.planId);
    return { plan, accepted: false, reasons: [reason] };
  }
  let goal: UltragoalItem | undefined;
  // annotate_ledger only records a note, so the plan is not written.
  if (kind !== 'annotate_ledger') {
    if (kind === 'add_subgoal') {
      goal = appendGoalToPlan(plan, { title: options.title ?? '', objective: options.objective ?? '', evidence: options.evidence, now: options.now }, now);
      goal.createdBySteer = true;
    } else if (kind === 'split_subgoal' || kind === 'mark_blocked_superseded') {
      if (target) applyReplacements(plan, target, children, options, now);
    } else if (kind === 'revise_pending_wording') {
      if (target) {
        if (options.title?.trim()) target.title = options.title.trim();
        if (options.objective?.trim()) target.objective = options.objective.trim();
        target.updatedAt = now;
      }
    } else if (kind === 'reorder_pending') {
      applyPendingOrder(plan, options.order ?? []);
    } else if (kind === 'unblock_goal') {
      // The user's decision: the goal is schedulable again, as a plain pending goal.
      if (target) {
        delete target.steeringStatus;
        target.updatedAt = now;
      }
    }
    plan.updatedAt = now;
    await writePlan(cwd, plan);
  }
  await appendLedger(cwd, {
    ts: now,
    event: 'steering_accepted',
    steeringKind: kind,
    goalId: goal?.id ?? target?.id,
    status: goal?.status,
    evidence: options.evidence,
    message: options.rationale,
  }, plan.planId);
  return { plan, accepted: true, reasons: [], goal };
}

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
export async function classifyBlocker(cwd: string, options: ClassifyBlockerOptions): Promise<{ plan: UltragoalPlan; goal: UltragoalItem }> {
  const plan = await readUltragoalPlan(cwd, options.planId);
  if (!BLOCKER_CLASSIFICATIONS.includes(options.classification as BlockerClassification)) {
    throw new UltragoalError(`Invalid --classification: ${options.classification}; expected resolvable or human_blocked.`);
  }
  const evidence = assertNonEmpty(options.evidence, '--evidence');
  const goal = plan.activeGoalId ? plan.goals.find((candidate) => candidate.id === plan.activeGoalId) : undefined;
  if (!goal || goal.status !== 'in_progress') {
    throw new UltragoalError('classify-blocker needs an active ultragoal: start the goal that is blocked before classifying its blocker.');
  }
  const now = iso(options.now);
  await appendLedger(cwd, {
    ts: now,
    event: 'blocker_classified',
    goalId: goal.id,
    status: goal.status,
    classification: options.classification as BlockerClassification,
    evidence,
  }, plan.planId);
  return { plan, goal };
}

/** Ledger events that end a blocker classification: after any of them the classification no longer describes the active goal. */
export const CLASSIFICATION_STALE_EVENTS: ReadonlySet<UltragoalLedgerEntry['event']> = new Set([
  'goal_started',
  'goal_resumed',
  'goal_retried',
  'goal_completed',
  'goal_failed',
  'goal_blocked',
  'goal_review_blocked',
  'final_review_failed',
  'aggregate_completed',
  'steering_accepted',
]);

/** The last blocker classification in the ledger, with `valid` set when it names the active goal and no later event ended it. */
export async function lastBlockerClassification(cwd: string, planId?: string): Promise<{ classification: BlockerClassification; goalId: string; evidence: string; valid: boolean } | null> {
  const plan = await readUltragoalPlan(cwd, planId);
  let raw = '';
  try {
    raw = await readFile(ultragoalLedgerPath(cwd, planId), 'utf-8');
  } catch {
    return null;
  }
  let last: UltragoalLedgerEntry | undefined;
  let stale = false;
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    let entry: UltragoalLedgerEntry;
    try {
      entry = JSON.parse(line) as UltragoalLedgerEntry;
    } catch {
      continue;
    }
    if (entry.event === 'blocker_classified') {
      last = entry;
      stale = false;
    } else if (CLASSIFICATION_STALE_EVENTS.has(entry.event)) {
      stale = true;
    }
  }
  if (!last?.classification || last.goalId === undefined) return null;
  return {
    classification: last.classification,
    goalId: last.goalId,
    evidence: last.evidence ?? '',
    valid: !stale && last.goalId === plan.activeGoalId,
  };
}

export async function recordFinalReviewBlockers(cwd: string, options: RecordFinalReviewBlockersOptions): Promise<{ plan: UltragoalPlan; blockedGoal: UltragoalItem; addedGoal: UltragoalItem }> {
  const plan = await readUltragoalPlan(cwd, options.planId);
  const goal = plan.goals.find((candidate) => candidate.id === options.goalId);
  if (!goal) throw new UltragoalError(`Unknown ultragoal id: ${options.goalId}`);
  assertNonEmpty(options.evidence, '--evidence');
  if (goal.status !== 'in_progress') {
    throw new UltragoalError(`Cannot record final review blockers for ${goal.id} while it is ${goal.status}; start or resume the ultragoal first.`);
  }
  if (!isFinalRunCompletionCandidate(plan, goal)) {
    throw new UltragoalError(`Cannot record final review blockers for ${goal.id}; it is not the only unresolved ultragoal story.`);
  }
  const ceiling = maxReviewBlockers();
  const reviewBlocked = plan.goals.filter((candidate) => candidate.status === 'review_blocked').length;
  if (ceiling > 0 && reviewBlocked >= ceiling) {
    // The refused findings are kept in the ledger. The goal stays in progress, so this row is the marker the Stop hook reads.
    await appendLedger(cwd, {
      ts: iso(options.now),
      event: 'final_review_failed',
      goalId: goal.id,
      status: goal.status,
      evidence: options.evidence,
      capped: true,
      boundTo: currentTreeBinding(cwd, TREE_BINDING_BUDGET_MS),
      message: 'Final review blocker ceiling reached; the round was refused and no blocker story was added.',
    }, plan.planId);
    throw new UltragoalError(`Cannot record another final review blocker round: ${reviewBlocked} goals are already review_blocked (${ULTRAGOAL_MAX_REVIEW_BLOCKERS_ENV}=${ceiling}). The refused findings are kept in the ledger as a capped final_review_failed row. Hand the remaining blockers to the user, then end this goal with \`omc ultragoal checkpoint --goal-id ${goal.id} --status failed --evidence <remaining blockers>\`.`);
  }

  const now = iso(options.now);
  const expectedObjective = expectedClaudeObjective(plan, goal);
  const aggregateMode = claudeGoalMode(plan) === 'aggregate';
  const reconciliation = reconcileClaudeGoalSnapshot(
    options.claudeGoal === undefined ? null : parseClaudeGoalSnapshot(options.claudeGoal),
    {
      expectedObjective,
      allowedStatuses: ['active'],
      requireSnapshot: true,
      requireComplete: false,
    },
  );
  if (!reconciliation.ok) {
    throw new UltragoalError(formatClaudeGoalReconciliation(reconciliation));
  }

  const addedGoal = appendGoalToPlan(plan, options, now);
  goal.status = 'review_blocked';
  goal.reviewBlockedAt = now;
  goal.updatedAt = now;
  goal.completedAt = undefined;
  goal.failedAt = undefined;
  goal.failureReason = undefined;
  goal.evidence = options.evidence;
  if (plan.activeGoalId === goal.id) delete plan.activeGoalId;
  plan.updatedAt = now;

  const boundTo = currentTreeBinding(cwd, TREE_BINDING_BUDGET_MS);
  await writePlan(cwd, plan);
  await appendLedger(cwd, {
    ts: now,
    event: 'final_review_failed',
    goalId: goal.id,
    status: goal.status,
    evidence: options.evidence,
    claudeGoal: options.claudeGoal,
    boundTo,
    message: aggregateMode
      ? 'Final aggregate code-review was not clean; blocker story was appended while Claude /goal remains active.'
      : 'Final per-story code-review was not clean; blocker story was appended and may require a fresh/available Claude /goal context.',
  }, plan.planId);
  await appendLedger(cwd, {
    ts: now,
    event: 'goal_added',
    goalId: addedGoal.id,
    status: addedGoal.status,
    evidence: options.evidence,
    message: addedGoal.title,
  }, plan.planId);
  await appendLedger(cwd, {
    ts: now,
    event: 'goal_review_blocked',
    goalId: goal.id,
    status: goal.status,
    evidence: options.evidence,
    claudeGoal: options.claudeGoal,
    boundTo,
  }, plan.planId);
  return { plan, blockedGoal: goal, addedGoal };
}

// The evidence of a user blocker says what the user must provide; a shorter text is not a reason to stop and ask.
const USER_BLOCKER_MIN_EVIDENCE_CHARS = 20;

/**
 * Records in the ledger that only the user can unblock the goal, before the agent asks one question. The goal status is
 * not changed, so the run stays in progress and the row stays visible to the final review.
 */
export async function recordUserBlocker(cwd: string, options: RecordUserBlockerOptions): Promise<{ plan: UltragoalPlan; goal: UltragoalItem }> {
  const plan = await readUltragoalPlan(cwd, options.planId);
  const goal = plan.goals.find((candidate) => candidate.id === options.goalId);
  if (!goal) throw new UltragoalError(`Unknown ultragoal id: ${options.goalId}`);
  const evidence = options.evidence.trim();
  if (evidence.length < USER_BLOCKER_MIN_EVIDENCE_CHARS) {
    throw new UltragoalError(`--evidence must name what the user has to provide, at least ${USER_BLOCKER_MIN_EVIDENCE_CHARS} characters.`);
  }
  await appendLedger(cwd, { ts: iso(), event: 'goal_user_blocked', goalId: goal.id, status: goal.status, evidence }, plan.planId);
  return { plan, goal };
}

const planFileAt = { brief: ultragoalBriefPath, goals: ultragoalGoalsPath, ledger: ultragoalLedgerPath };

/** A plan file as the model reads it from cwd: relative to cwd, and the same file wherever the state root is (git root, OMC_STATE_DIR). */
export function planPathFromCwd(cwd: string, planId: string | undefined, file: keyof typeof planFileAt): string {
  return repoRelative(cwd, planFileAt[file](cwd, planId));
}

/**
 * The /goal handoff for the goal. `cwd` is the directory the instruction is shown from; the CLI runs in it. `replanHints` is the
 * advisory [REPLAN HINTS] block (OMC_REPLAN_HINTS=1), appended after the handoff; it never changes which goal is started.
 */
export function buildClaudeGoalInstruction(goal: UltragoalItem, plan: UltragoalPlan, cwd: string = process.cwd(), replanHints = ''): string {
  const handoff = claudeGoalMode(plan) === 'aggregate'
    ? buildAggregateClaudeGoalInstruction(goal, plan, cwd)
    : buildPerStoryClaudeGoalInstruction(goal, plan, cwd);
  return replanHints ? `${handoff}\n\n${replanHints}` : handoff;
}

function buildPerStoryClaudeGoalInstruction(goal: UltragoalItem, plan: UltragoalPlan, cwd: string): string {
  const createPayload = {
    condition: goal.objective,
    ...(goal.tokenBudget ? { token_budget: goal.tokenBudget } : {}),
  };
  const finalStory = isFinalRunCompletionCandidate(plan, goal);
  return [
    'Ultragoal active-goal handoff',
    `Plan: ${planPathFromCwd(cwd, plan.planId, 'goals')}`,
    `Ledger: ${planPathFromCwd(cwd, plan.planId, 'ledger')}`,
    `Goal: ${goal.id} — ${goal.title}`,
    '',
    'Claude /goal integration constraints (model-facing — OMC cannot mutate Claude /goal state from a shell):',
    '- If `omc` is not on PATH on a plugin-only install, replace the `omc` prefix in these commands with `oh-my-claudecode.js` or `node <plugin-root>/bin/oh-my-claudecode.js`.',
    '- First confirm the active Claude /goal for this session; if none is active, invoke /goal <condition> with the payload below. If you cannot invoke /goal in this session (e.g. standalone Claude Code), ask the user to type it and wait; --claude-goal-json reconciles the ledger only and does not satisfy the PreToolUse /goal guard.',
    '- If a different active Claude /goal exists, finish or clear that /goal before starting this ultragoal.',
    '- If the active /goal is a different completed legacy goal and the Claude session refuses to set a new /goal, continue this ultragoal in a fresh Claude Code session (same repo/worktree) and invoke /goal there.',
    `- To preserve the durable ledger before switching sessions, record the non-terminal blocker without failing this goal: omc ultragoal checkpoint --goal-id ${goal.id} --status blocked --evidence "<completed legacy Claude goal blocks new /goal in this session>" --claude-goal-json "<goal snapshot JSON or path>"`,
    '- Work only this goal until its completion audit passes.',
    finalStory
      ? '- Final mandatory quality gate: run ai-slop-cleaner on changed files even when it is a no-op, rerun verification, then run the code-reviewer agent (recommendation) and the architect agent (architectStatus).'
      : '- This is not the final ultragoal story; do not run the final ai-slop-cleaner/review gate yet.',
    finalStory
      ? '- If the final review is not APPROVE with architect status CLEAR, do not clear the /goal. Record blockers with:'
      : '- After the goal is actually complete, clear or update the active /goal (run /goal clear once the auto-clear has not already fired), then share a fresh /goal snapshot and checkpoint the ledger with:',
    finalStory
      ? `  omc ultragoal record-review-blockers --goal-id ${goal.id} --title "Resolve final code-review blockers" --objective "<blocker-resolution objective>" --evidence "<review findings>" --claude-goal-json "<active /goal snapshot JSON or path>"`
      : `  omc ultragoal checkpoint --goal-id ${goal.id} --status complete --evidence "<tests/files/PR evidence>" --claude-goal-json "<fresh /goal snapshot JSON or path>"`,
    finalStory
      ? '- In legacy per-story mode, the blocker story may require a fresh/available Claude /goal context because this story remains an active incomplete /goal; do not claim it is complete.'
      : null,
    finalStory
      ? '- If the final review is clean (APPROVE + CLEAR), clear the /goal (or wait for the auto-clear), then checkpoint with --quality-gate-json:'
      : null,
    finalStory
      ? `  omc ultragoal checkpoint --goal-id ${goal.id} --status complete --evidence "<tests/files/PR evidence>" --claude-goal-json "<fresh complete /goal snapshot JSON or path>" --quality-gate-json "<quality gate JSON or path>"`
      : null,
    '- If blocked or failed, checkpoint with --status failed and the failure evidence; rerun complete-goals --retry-failed to resume.',
    '',
    'Suggested /goal payload (model-facing — invoke /goal in-session; if you cannot, e.g. standalone Claude Code, ask the user to):',
    JSON.stringify(createPayload, null, 2),
    '',
    'Objective (use as the /goal condition):',
    goal.objective,
  ].filter((line): line is string => line !== null).join('\n');
}

function buildAggregateClaudeGoalInstruction(goal: UltragoalItem, plan: UltragoalPlan, cwd: string): string {
  const objective = plan.claudeObjective ?? aggregateClaudeObjective(plan.goals, plan.planId);
  const finalStory = isFinalRunCompletionCandidate(plan, goal);
  const statusOutputProof = plan.claudeObjectiveProof === 'status-output';
  const turnLimited = statusOutputProof && goalMaxTurns() > 0;
  const createPayload = { condition: objective };
  const checkpointStatus = finalStory && !statusOutputProof ? 'complete' : 'active';
  return [
    'Ultragoal aggregate-goal handoff',
    `Plan: ${planPathFromCwd(cwd, plan.planId, 'goals')}`,
    `Ledger: ${planPathFromCwd(cwd, plan.planId, 'ledger')}`,
    `Goal: ${goal.id} — ${goal.title}`,
    '',
    'Claude /goal integration constraints (model-facing — OMC cannot mutate Claude /goal state from a shell):',
    '- If `omc` is not on PATH on a plugin-only install, replace the `omc` prefix in these commands with `oh-my-claudecode.js` or `node <plugin-root>/bin/oh-my-claudecode.js`.',
    '- Claude /goal = the whole ultragoal run; OMC G001/G002/etc. = ledger stories.',
    '- First confirm the active Claude /goal for this session; if none is active, invoke /goal <condition> with the aggregate payload below. If you cannot invoke /goal in this session (e.g. standalone Claude Code), ask the user to type it and wait; --claude-goal-json reconciles the ledger only and does not satisfy the PreToolUse /goal guard.',
    '- If the active /goal already reports the same aggregate objective as active, continue this OMC story without setting a new /goal.',
    '- If a different active or incomplete Claude /goal exists, finish or clear that /goal before starting this ultragoal; do not claim a shell command can replace Claude /goal state.',
    finalStory
      ? '- This is the final pending story: run the mandatory final ai-slop-cleaner pass, rerun verification, and run the code-reviewer agent (recommendation) and the architect agent (architectStatus) before any /goal clear.'
      : '- This is not the final story: do not clear the /goal yet; the aggregate Claude /goal must remain active while later OMC stories remain.',
    finalStory
      ? '- If the final review is not APPROVE with architect status CLEAR, do not clear the /goal. Record durable blocker work first:'
      : null,
    finalStory
      ? `  omc ultragoal record-review-blockers --goal-id ${goal.id} --title "Resolve final code-review blockers" --objective "<blocker-resolution objective>" --evidence "<review findings>" --claude-goal-json "<active /goal snapshot JSON or path>"`
      : null,
    finalStory && !statusOutputProof
      ? '- If the final review is clean (APPROVE + CLEAR), clear the /goal (or let the auto-clear fire when the condition holds), share a fresh complete /goal snapshot, then checkpoint with --quality-gate-json.'
      : null,
    finalStory && statusOutputProof
      ? '- If the final review is clean (APPROVE + CLEAR), checkpoint with --quality-gate-json while the /goal is still active, then run `omc ultragoal status`. The /goal clears itself once that output prints the DONE line.'
      : null,
    finalStory && strictGateFromEnv()
      ? '- Strict final gate (OMC_ULTRAGOAL_STRICT_GATE=1): commit the work first, then run the code-reviewer and architect agents on the committed tree, then checkpoint. A commit after the review voids its records. Each reviewer ends its reply with the verdict section of its role.'
      : null,
    `- Checkpoint this OMC story with a fresh /goal snapshot whose objective matches the aggregate payload and whose status is ${checkpointStatus}:`,
    finalStory && !statusOutputProof
      ? `  omc ultragoal checkpoint --goal-id ${goal.id} --status complete --evidence "<tests/files/PR evidence>" --claude-goal-json "<fresh complete /goal snapshot JSON or path>" --quality-gate-json "<quality gate JSON or path>"`
      : `  omc ultragoal checkpoint --goal-id ${goal.id} --status complete --evidence "<tests/files/PR evidence>" --claude-goal-json "<fresh /goal snapshot JSON or path>"${finalStory ? ' --quality-gate-json "<quality gate JSON or path>"' : ''}`,
    turnLimited
      ? '- If the turn limit clears the /goal before the DONE line prints, ask the user to set /goal again with the same condition, and do not checkpoint with status complete.'
      : null,
    '- If blocked or failed, checkpoint with --status failed and the failure evidence; rerun complete-goals --retry-failed to resume.',
    '',
    'Suggested /goal payload (model-facing — invoke /goal in-session; if you cannot, e.g. standalone Claude Code, ask the user to):',
    JSON.stringify(createPayload, null, 2),
    '',
    'Aggregate /goal condition:',
    objective,
    '',
    'Current OMC story objective:',
    goal.objective,
  ].filter((line): line is string => line !== null).join('\n');
}
