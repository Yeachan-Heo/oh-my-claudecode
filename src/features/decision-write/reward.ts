/**
 * Human reward for one ultragoal goal: `omc ultragoal reward preview|apply`.
 *
 * The record follows the human_reward part of decision_write_contract_v0 in loopx (Apache-2.0,
 * docs/reference/contracts/reward-gate-direct-write-contract.md): the contract fields, the rejection of unknown fields
 * and private-looking text, and the preview_id handshake. The judgment is bound to one run: `target_ref` is the ts of
 * the goal_started row of the goal in ledger.jsonl. The record is appended to decisions.jsonl and nothing else is written.
 * The private-text rules are the boundary owner's (scripts/lib/public-safe-text.mjs).
 */

import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { classifyPrivateText, PUBLIC_BOUNDARY_CATEGORIES } from '../../../scripts/lib/public-safe-text.mjs';
import { ultragoalDecisionsPath, ultragoalLedgerPath } from '../../ultragoal/artifacts.js';

export const REWARD_DECISION_KIND = 'human_reward';
export const REWARD_SOURCE_OF_TRUTH = 'run_bound_human_reward_overlay';
export const REWARD_WRITE_EFFECT = 'appends one human_reward row to decisions.jsonl; goals.json and ledger.jsonl stay unchanged';
export const REWARD_PROJECT_AGENT_VISIBILITY = 'omc ultragoal status lists the reward in its text output';

const DEFAULT_DECISION = 'rated';
const MAX_TEXT_LENGTH = 300;
const GOAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PLAN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REWARD_NUMBER = /^-?\d+(?:\.\d+)?$/;
const VALUE_OPTIONS = new Set(['--goal-id', '--target', '--reward', '--reason', '--decision', '--follow-up', '--preview-id', '--plan-id']);

export type RewardErrorCode = 'invalid_input' | 'unknown_target' | 'stale_preview';

export class RewardError extends Error {
  readonly code: RewardErrorCode;

  constructor(code: RewardErrorCode, message: string) {
    super(message);
    this.name = 'RewardError';
    this.code = code;
  }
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

function invalid(message: string): RewardError {
  return new RewardError('invalid_input', message);
}

/**
 * Parses the words after `omc ultragoal reward`. Unknown options, positional words and an option without a value are
 * refused: a field the contract does not name is never ignored.
 */
export function parseRewardArgs(args: readonly string[]): RewardArgs {
  const [action, ...rest] = args;
  if (action !== 'preview' && action !== 'apply') throw invalid('Expected `reward preview` or `reward apply`.');
  const values = new Map<string, string>();
  let json = false;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    const equals = arg.indexOf('=');
    const option = equals >= 0 ? arg.slice(0, equals) : arg;
    if (!option.startsWith('--')) throw invalid('Unexpected positional argument.');
    if (!VALUE_OPTIONS.has(option)) throw invalid('Unknown option.');
    if (action === 'preview' && option === '--preview-id') throw invalid('Option --preview-id belongs to reward apply.');
    if (values.has(option)) throw invalid('Option given twice.');
    const value = equals >= 0 ? arg.slice(equals + 1) : rest[++index];
    if (value === undefined || (equals < 0 && value.startsWith('--'))) throw invalid('Option without a value.');
    values.set(option, value);
  }
  // The plan id names a directory under .omc/ultragoal/plans/: one path segment, never a path.
  const planId = values.get('--plan-id');
  if (planId !== undefined && !PLAN_ID.test(planId)) throw invalid('Invalid --plan-id.');
  return {
    action,
    input: {
      goalId: values.get('--goal-id') ?? '',
      target: values.get('--target') ?? '',
      reward: values.get('--reward') ?? '',
      reason: values.get('--reason') ?? '',
      decision: values.get('--decision'),
      followUp: values.get('--follow-up'),
    },
    previewId: values.get('--preview-id'),
    planId: values.get('--plan-id'),
    json,
  };
}

/** A free-text field: trimmed, non-empty, compact, and free of the private categories the boundary rejects. */
function publicText(value: string, option: string, settings: PublicTextSettings): string {
  const text = value.trim();
  if (text === '') throw invalid(`Missing ${option}.`);
  if (text.length > MAX_TEXT_LENGTH) throw invalid(`${option} is longer than ${MAX_TEXT_LENGTH} characters.`);
  const hits = classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES, {
    orgMarkers: settings.orgMarkers,
    allowedUrls: settings.allowedUrls,
  });
  if (hits.length > 0) {
    const categories = [...new Set(hits.map((hit) => hit.category))].join(', ');
    throw invalid(`${option} contains private-looking text (${categories}).`);
  }
  return text;
}

/** Checks the fields and builds the human_reward payload. Nothing is read from the repository here. */
export function validateRewardInput(input: RewardInput, settings: PublicTextSettings): RewardPayload {
  const goalId = input.goalId.trim();
  if (!GOAL_ID.test(goalId)) throw invalid('Missing or invalid --goal-id.');
  const target = input.target.trim();
  if (target === '' || Number.isNaN(Date.parse(target))) throw invalid('Missing or invalid --target; expected the ts of the goal_started row.');
  if (!REWARD_NUMBER.test(input.reward)) throw invalid('Invalid --reward; expected a decimal number.');
  const payload: RewardPayload = {
    decision_kind: REWARD_DECISION_KIND,
    goal_id: goalId,
    target_ref: target,
    decision: publicText(input.decision ?? DEFAULT_DECISION, '--decision', settings),
    reward: Number(input.reward),
    reason_summary: publicText(input.reason, '--reason', settings),
    source_of_truth: REWARD_SOURCE_OF_TRUTH,
    write_effect: REWARD_WRITE_EFFECT,
    project_agent_visibility: REWARD_PROJECT_AGENT_VISIBILITY,
  };
  if (input.followUp !== undefined) payload.follow_up = publicText(input.followUp, '--follow-up', settings);
  return payload;
}

export interface RewardOptions {
  planId?: string;
  settings: PublicTextSettings;
}

export type RewardPreview = RewardPayload & { preview_id: string };

/** Canonical JSON: object keys sorted at every level, so the same payload always gives the same bytes. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** SHA-256 of the canonical payload and the number of rows already in decisions.jsonl. */
export function rewardPreviewId(payload: RewardPayload, decisionRows: number): string {
  return createHash('sha256').update(canonicalJson({ payload, decision_rows: decisionRows })).digest('hex');
}

/** Non-empty lines of a JSONL file; a missing file has no lines. */
async function readLines(path: string): Promise<string[]> {
  try {
    return (await readFile(path, 'utf-8')).split('\n').filter((line) => line.trim() !== '');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** The ts of every goal_started row of the goal: the targets a reward can be bound to. Unreadable lines are skipped. */
async function goalStartTimes(cwd: string, goalId: string, planId: string | undefined): Promise<string[]> {
  const starts: string[] = [];
  for (const line of await readLines(ultragoalLedgerPath(cwd, planId))) {
    let row: { event?: unknown; goalId?: unknown; ts?: unknown };
    try {
      row = JSON.parse(line) as { event?: unknown; goalId?: unknown; ts?: unknown };
    } catch {
      continue;
    }
    if (row.event === 'goal_started' && row.goalId === goalId && typeof row.ts === 'string') starts.push(row.ts);
  }
  return starts;
}

/**
 * Checks the input and the target, and returns the payload with its preview_id. Writes nothing: `apply` recomputes the
 * same id from the same input and refuses when the id differs (a changed payload or another decisions row).
 */
export async function previewHumanReward(cwd: string, input: RewardInput, options: RewardOptions): Promise<RewardPreview> {
  const payload = validateRewardInput(input, options.settings);
  const starts = await goalStartTimes(cwd, payload.goal_id, options.planId);
  if (!starts.includes(payload.target_ref)) {
    throw new RewardError('unknown_target', 'No goal_started row of this goal has that ts. Pass the ts of the goal start from the ledger.');
  }
  const rows = (await readLines(ultragoalDecisionsPath(cwd, options.planId))).length;
  return { ...payload, preview_id: rewardPreviewId(payload, rows) };
}

export type RewardRecord = RewardPreview & { ts: string };

/**
 * Appends the reward as one row of decisions.jsonl, when the preview id recomputed from the same input still matches.
 * This is the only write of the feature; goals.json and ledger.jsonl are not touched.
 */
export async function applyHumanReward(cwd: string, input: RewardInput, previewId: string, options: RewardOptions): Promise<RewardRecord> {
  // Checked before any directory is created: a refused apply (an unknown target, a stale preview) leaves no plan directory.
  await checkPreview(cwd, input, previewId, options);
  const path = ultragoalDecisionsPath(cwd, options.planId);
  await mkdir(dirname(path), { recursive: true });
  // One apply at a time: the lock file is created exclusively, and the id check and the append happen inside the lock, so
  // two applies cannot both see the same count of decision rows. A lock left by a crash must be deleted by hand.
  const lock = `${path}.lock`;
  try {
    await writeFile(lock, '', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw invalid('Another reward apply holds the lock next to decisions.jsonl. If no apply is running, delete the .lock file and run apply again.');
    }
    throw error;
  }
  try {
    const preview = await checkPreview(cwd, input, previewId, options);
    const record: RewardRecord = { ts: new Date().toISOString(), ...preview };
    await appendFile(path, `${JSON.stringify(record)}\n`);
    return record;
  } finally {
    await rm(lock, { force: true });
  }
}

/** Recomputes the preview of the input and refuses it when its id differs (a changed payload or another decisions row). */
async function checkPreview(cwd: string, input: RewardInput, previewId: string, options: RewardOptions): Promise<RewardPreview> {
  const preview = await previewHumanReward(cwd, input, options);
  if (preview.preview_id !== previewId) {
    throw new RewardError('stale_preview', 'The preview is stale: the reward or the decisions file changed since the preview. Run preview again.');
  }
  return preview;
}

export type HumanRewardRow = RewardRecord;

/** The human_reward rows of the plan, in file order. Other rows and unreadable lines are skipped. */
export async function readHumanRewards(cwd: string, planId?: string): Promise<HumanRewardRow[]> {
  const rows: HumanRewardRow[] = [];
  for (const line of await readLines(ultragoalDecisionsPath(cwd, planId))) {
    let row: Partial<HumanRewardRow>;
    try {
      row = JSON.parse(line) as Partial<HumanRewardRow>;
    } catch {
      continue;
    }
    if (row.decision_kind === REWARD_DECISION_KIND) rows.push(row as HumanRewardRow);
  }
  return rows;
}

/**
 * Why `reward apply` is refused, or null. An agent is refused on the usual routes: a Claude Code child session is an agent
 * process, and a stdin that is not a terminal is a pipe or a script. The user runs apply in a terminal. The PreToolUse
 * guard in pre-tool-enforcer.mjs refuses the Bash and file-write routes it can see; it does not stop every possible script.
 */
export function applyRefusal(env: NodeJS.ProcessEnv, stdinIsTTY: boolean): string | null {
  if (env.CLAUDE_CODE_CHILD_SESSION) return 'CLAUDE_CODE_CHILD_SESSION is set (an agent process); run apply in a terminal yourself.';
  if (!stdinIsTTY) return 'stdin is not a terminal; run apply in a terminal yourself.';
  return null;
}
