import { describe, expect, it } from 'vitest';
import { parseRewardArgs, RewardError, validateRewardInput } from '../reward.js';

const NO_MARKERS = { orgMarkers: [], allowedUrls: [] };
const VALID_FLAGS = ['preview', '--goal-id', 'G001-x', '--target', '2026-12-16T10:00:00.000Z', '--reward', '4', '--reason', 'green tests'];

function invalidInput(run: () => unknown): RewardError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RewardError);
    return error as RewardError;
  }
  throw new Error('expected a RewardError');
}

describe('reward arguments', () => {
  it('reads the action and the four required fields', () => {
    const parsed = parseRewardArgs(VALID_FLAGS);
    expect(parsed.action).toBe('preview');
    expect(parsed.input).toEqual({
      goalId: 'G001-x',
      target: '2026-12-16T10:00:00.000Z',
      reward: '4',
      reason: 'green tests',
    });
    expect(parsed.json).toBe(false);
  });

  it('accepts the --flag=value form and the optional fields', () => {
    const parsed = parseRewardArgs(['apply', '--goal-id=G001-x', '--target=2026-12-16T10:00:00.000Z', '--reward=-2.5', '--reason=late', '--decision=rework', '--follow-up=retest', '--preview-id=abc', '--plan-id=p1', '--json']);
    expect(parsed.action).toBe('apply');
    expect(parsed.input).toMatchObject({ reward: '-2.5', decision: 'rework', followUp: 'retest' });
    expect(parsed.previewId).toBe('abc');
    expect(parsed.planId).toBe('p1');
    expect(parsed.json).toBe(true);
  });

  it('refuses an unknown flag, a positional word, a flag without a value, and an action other than preview or apply', () => {
    expect(invalidInput(() => parseRewardArgs([...VALID_FLAGS, '--foo', 'x'])).code).toBe('invalid_input');
    expect(invalidInput(() => parseRewardArgs([...VALID_FLAGS, 'stray'])).code).toBe('invalid_input');
    expect(invalidInput(() => parseRewardArgs(['preview', '--goal-id'])).code).toBe('invalid_input');
    expect(invalidInput(() => parseRewardArgs(['record', ...VALID_FLAGS.slice(1)])).code).toBe('invalid_input');
  });

  it('refuses --preview-id on preview, because a preview has no id to pass', () => {
    expect(invalidInput(() => parseRewardArgs([...VALID_FLAGS, '--preview-id', 'x'])).code).toBe('invalid_input');
  });
});

describe('reward payload', () => {
  const input = { goalId: 'G001-x', target: '2026-12-16T10:00:00.000Z', reward: '4', reason: 'green tests' };

  it('builds the human_reward payload with the contract fields and a default decision', () => {
    const payload = validateRewardInput(input, NO_MARKERS);
    expect(payload).toEqual({
      decision_kind: 'human_reward',
      goal_id: 'G001-x',
      target_ref: '2026-12-16T10:00:00.000Z',
      decision: 'rated',
      reward: 4,
      reason_summary: 'green tests',
      source_of_truth: 'run_bound_human_reward_overlay',
      write_effect: expect.any(String),
      project_agent_visibility: expect.any(String),
    });
    expect(payload).not.toHaveProperty('follow_up');
  });

  it('keeps an optional follow-up and a decision label', () => {
    const payload = validateRewardInput({ ...input, decision: 'accept', followUp: 'run the release check' }, NO_MARKERS);
    expect(payload).toMatchObject({ decision: 'accept', follow_up: 'run the release check' });
  });

  it('accepts only a plain decimal reward', () => {
    expect(validateRewardInput({ ...input, reward: '-2.5' }, NO_MARKERS).reward).toBe(-2.5);
    for (const reward of ['', 'four', '1e3', 'NaN', 'Infinity', '4 5']) {
      expect(invalidInput(() => validateRewardInput({ ...input, reward }, NO_MARKERS)).code, reward).toBe('invalid_input');
    }
  });

  it('refuses a target that is not a date, a missing goal id, and an empty reason', () => {
    expect(invalidInput(() => validateRewardInput({ ...input, target: 'yesterday' }, NO_MARKERS)).code).toBe('invalid_input');
    expect(invalidInput(() => validateRewardInput({ ...input, goalId: ' ' }, NO_MARKERS)).code).toBe('invalid_input');
    expect(invalidInput(() => validateRewardInput({ ...input, reason: '   ' }, NO_MARKERS)).code).toBe('invalid_input');
  });

  it('refuses a reason over 300 characters, so the record stays compact', () => {
    expect(invalidInput(() => validateRewardInput({ ...input, reason: 'x'.repeat(301) }, NO_MARKERS)).code).toBe('invalid_input');
  });

  it('refuses private-looking text in any free-text field, without echoing it', () => {
    const local = invalidInput(() => validateRewardInput({ ...input, reason: 'built under /home/u/x' }, NO_MARKERS));
    expect(local.code).toBe('invalid_input');
    expect(local.message).not.toContain('/home/u/x');
    const credential = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123';
    const secret = invalidInput(() => validateRewardInput({ ...input, followUp: `rotate ${credential}` }, NO_MARKERS));
    expect(secret.code).toBe('invalid_input');
    expect(secret.message).not.toContain(credential);
    expect(invalidInput(() => validateRewardInput({ ...input, decision: '/opt/x' }, NO_MARKERS)).code).toBe('invalid_input');
  });

  it('applies the organization markers of the configuration', () => {
    const markers = { orgMarkers: ['acme-internal'], allowedUrls: [] };
    expect(invalidInput(() => validateRewardInput({ ...input, reason: 'reviewed by acme-internal' }, markers)).code).toBe('invalid_input');
    expect(validateRewardInput({ ...input, reason: 'reviewed by the team' }, markers).reason_summary).toBe('reviewed by the team');
  });
});
