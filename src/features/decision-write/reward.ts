/**
 * Human reward for one ultragoal goal: `omc ultragoal reward preview|apply`.
 *
 * The record follows the human_reward part of decision_write_contract_v0 in loopx (Apache-2.0,
 * docs/reference/contracts/reward-gate-direct-write-contract.md): the contract fields, the rejection of unknown fields
 * and private-looking text, and the preview_id handshake. The judgment is bound to one run: `target_ref` is the ts of
 * the goal_started row of the goal in ledger.jsonl. The record is appended to decisions.jsonl and nothing else is written.
 * The private-text rules are the boundary owner's (scripts/lib/public-safe-text.mjs).
 */

import { classifyPrivateText, PUBLIC_BOUNDARY_CATEGORIES } from '../../../scripts/lib/public-safe-text.mjs';

export const REWARD_DECISION_KIND = 'human_reward';
export const REWARD_SOURCE_OF_TRUTH = 'run_bound_human_reward_overlay';
export const REWARD_WRITE_EFFECT = 'appends one human_reward row to decisions.jsonl; goals.json and ledger.jsonl stay unchanged';
export const REWARD_PROJECT_AGENT_VISIBILITY = 'omc ultragoal status lists the reward next to its goal';

const DEFAULT_DECISION = 'rated';
const MAX_TEXT_LENGTH = 300;
const GOAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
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
