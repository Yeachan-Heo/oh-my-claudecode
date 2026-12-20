import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { createUltragoalPlan, startNextUltragoal } from '../../../ultragoal/artifacts.js';
import { previewHumanReward, RewardError, type RewardInput } from '../reward.js';

const NO_MARKERS = { orgMarkers: [], allowedUrls: [] };

let cwd = '';
let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let originalStateDir: string | undefined;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'omc-reward-preview-'));
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  originalStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  clearWorktreeCache();
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = originalStateDir;
  clearWorktreeCache();
  await rm(cwd, { recursive: true, force: true });
});

// Creates one plan and starts its first goal; returns the goal id and the ts of its goal_started row.
async function startedGoal(planId?: string): Promise<{ goalId: string; ts: string }> {
  await createUltragoalPlan(cwd, {
    brief: '- Build the CLI\n',
    goals: [{ title: 'First', objective: 'Complete first milestone.' }],
    planId,
  });
  await startNextUltragoal(cwd, { planId });
  const ledgerPath = planId ? join(cwd, '.omc', 'ultragoal', 'plans', planId, 'ledger.jsonl') : join(cwd, '.omc', 'ultragoal', 'ledger.jsonl');
  const rows = (await readFile(ledgerPath, 'utf-8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, string>);
  const started = rows.find((row) => row.event === 'goal_started');
  if (!started?.goalId || !started.ts) throw new Error('the plan has no goal_started row');
  return { goalId: started.goalId, ts: started.ts };
}

function reviewInput(goalId: string, ts: string, overrides: Partial<RewardInput> = {}): RewardInput {
  return { goalId, target: ts, reward: '4', reason: 'green tests', ...overrides };
}

describe('reward preview', () => {
  it('returns a SHA-256 preview id and the payload, and writes no file', async () => {
    const { goalId, ts } = await startedGoal();
    const goalsBefore = await readFile(join(cwd, '.omc', 'ultragoal', 'goals.json'), 'utf-8');
    const ledgerBefore = await readFile(join(cwd, '.omc', 'ultragoal', 'ledger.jsonl'), 'utf-8');

    const preview = await previewHumanReward(cwd, reviewInput(goalId, ts), { settings: NO_MARKERS });

    expect(preview.preview_id).toMatch(/^[0-9a-f]{64}$/);
    expect(preview).toMatchObject({ decision_kind: 'human_reward', goal_id: goalId, target_ref: ts, reward: 4, reason_summary: 'green tests' });
    expect(existsSync(join(cwd, '.omc', 'ultragoal', 'decisions.jsonl'))).toBe(false);
    expect(await readFile(join(cwd, '.omc', 'ultragoal', 'goals.json'), 'utf-8')).toBe(goalsBefore);
    expect(await readFile(join(cwd, '.omc', 'ultragoal', 'ledger.jsonl'), 'utf-8')).toBe(ledgerBefore);
  });

  it('gives the same id for the same payload and another id when the reward changes', async () => {
    const { goalId, ts } = await startedGoal();
    const first = await previewHumanReward(cwd, reviewInput(goalId, ts), { settings: NO_MARKERS });
    const again = await previewHumanReward(cwd, reviewInput(goalId, ts), { settings: NO_MARKERS });
    const other = await previewHumanReward(cwd, reviewInput(goalId, ts, { reward: '5' }), { settings: NO_MARKERS });
    expect(again.preview_id).toBe(first.preview_id);
    expect(other.preview_id).not.toBe(first.preview_id);
  });

  it('changes the id when another row is appended to decisions.jsonl', async () => {
    const { goalId, ts } = await startedGoal();
    const before = await previewHumanReward(cwd, reviewInput(goalId, ts), { settings: NO_MARKERS });
    await appendFile(join(cwd, '.omc', 'ultragoal', 'decisions.jsonl'), '{"decision_kind":"human_reward"}\n');
    const after = await previewHumanReward(cwd, reviewInput(goalId, ts), { settings: NO_MARKERS });
    expect(after.preview_id).not.toBe(before.preview_id);
  });

  it('refuses a target that is not the goal_started ts of that goal, with unknown_target', async () => {
    const { goalId, ts } = await startedGoal();
    const unknown = await previewHumanReward(cwd, reviewInput(goalId, '2000-01-01T00:00:00.000Z'), { settings: NO_MARKERS }).catch((error: unknown) => error);
    expect(unknown).toBeInstanceOf(RewardError);
    expect((unknown as RewardError).code).toBe('unknown_target');
    const otherGoal = await previewHumanReward(cwd, reviewInput('G999-missing', ts), { settings: NO_MARKERS }).catch((error: unknown) => error);
    expect((otherGoal as RewardError).code).toBe('unknown_target');
  });

  it('reads the ledger of the plan named by planId', async () => {
    const { goalId, ts } = await startedGoal('p1');
    const preview = await previewHumanReward(cwd, reviewInput(goalId, ts), { planId: 'p1', settings: NO_MARKERS });
    expect(preview.target_ref).toBe(ts);
    expect(existsSync(join(cwd, '.omc', 'ultragoal', 'plans', 'p1', 'decisions.jsonl'))).toBe(false);
  });
});
