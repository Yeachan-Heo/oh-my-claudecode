import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ultragoalCommand } from '../../../cli/commands/ultragoal.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { createUltragoalPlan, startNextUltragoal } from '../../../ultragoal/artifacts.js';
import { applyHumanReward, applyRefusal, parseRewardArgs, previewHumanReward, readHumanRewards, RewardError, type RewardInput } from '../reward.js';

const NO_MARKERS = { orgMarkers: [], allowedUrls: [] };

let cwd = '';
let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let originalStateDir: string | undefined;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'omc-reward-apply-'));
  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  originalStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  clearWorktreeCache();
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = originalStateDir;
  clearWorktreeCache();
  await rm(cwd, { recursive: true, force: true });
});

async function startedGoal(): Promise<{ goalId: string; ts: string }> {
  await createUltragoalPlan(cwd, { brief: '- Build the CLI\n', goals: [{ title: 'First', objective: 'Complete first milestone.' }] });
  await startNextUltragoal(cwd, {});
  const rows = (await readFile(join(cwd, '.omc', 'ultragoal', 'ledger.jsonl'), 'utf-8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, string>);
  const started = rows.find((row) => row.event === 'goal_started');
  if (!started?.goalId || !started.ts) throw new Error('the plan has no goal_started row');
  return { goalId: started.goalId, ts: started.ts };
}

function rewardInput(goalId: string, ts: string, overrides: Partial<RewardInput> = {}): RewardInput {
  return { goalId, target: ts, reward: '4', reason: 'green tests', ...overrides };
}

// Sets process.stdin.isTTY for one test; the returned function restores it.
function setStdinIsTTY(value: boolean): () => void {
  const before = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
  return () => {
    if (before) Object.defineProperty(process.stdin, 'isTTY', before);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  };
}

function decisionsPath(): string {
  return join(cwd, '.omc', 'ultragoal', 'decisions.jsonl');
}

function decisionRows(): Array<Record<string, unknown>> {
  return readFileSync(join(cwd, '.omc', 'ultragoal', 'decisions.jsonl'), 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('reward apply', () => {
  it('appends one human_reward row and leaves goals.json and ledger.jsonl byte-identical', async () => {
    const { goalId, ts } = await startedGoal();
    const goalsBefore = await readFile(join(cwd, '.omc', 'ultragoal', 'goals.json'), 'utf-8');
    const ledgerBefore = await readFile(join(cwd, '.omc', 'ultragoal', 'ledger.jsonl'), 'utf-8');
    const preview = await previewHumanReward(cwd, rewardInput(goalId, ts), { settings: NO_MARKERS });

    const record = await applyHumanReward(cwd, rewardInput(goalId, ts), preview.preview_id, { settings: NO_MARKERS });

    expect(record).toMatchObject({ decision_kind: 'human_reward', goal_id: goalId, reward: 4, preview_id: preview.preview_id });
    expect(record.ts).toEqual(expect.any(String));
    const rows = decisionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision_kind: 'human_reward', preview_id: preview.preview_id });
    expect(await readFile(join(cwd, '.omc', 'ultragoal', 'goals.json'), 'utf-8')).toBe(goalsBefore);
    expect(await readFile(join(cwd, '.omc', 'ultragoal', 'ledger.jsonl'), 'utf-8')).toBe(ledgerBefore);
  });

  it('refuses a preview id that no longer matches, with stale_preview, and appends nothing', async () => {
    const { goalId, ts } = await startedGoal();
    const preview = await previewHumanReward(cwd, rewardInput(goalId, ts), { settings: NO_MARKERS });
    await appendFile(join(cwd, '.omc', 'ultragoal', 'decisions.jsonl'), `${JSON.stringify({ decision_kind: 'other' })}\n`);

    const stale = await applyHumanReward(cwd, rewardInput(goalId, ts), preview.preview_id, { settings: NO_MARKERS }).catch((error: unknown) => error);
    expect(stale).toBeInstanceOf(RewardError);
    expect((stale as RewardError).code).toBe('stale_preview');
    expect(decisionRows()).toHaveLength(1);
  });

  it('refuses an unknown target before it creates the plan directory', async () => {
    const { goalId } = await startedGoal();
    const refused = await applyHumanReward(cwd, rewardInput(goalId, '1999-01-01T00:00:00.000Z'), 'unused', { settings: NO_MARKERS, planId: 'typo' }).catch((error: unknown) => error);
    expect((refused as RewardError).code).toBe('unknown_target');
    expect(existsSync(join(cwd, '.omc', 'ultragoal', 'plans', 'typo'))).toBe(false);
  });

  it('refuses an id of a different payload, with stale_preview', async () => {
    const { goalId, ts } = await startedGoal();
    const preview = await previewHumanReward(cwd, rewardInput(goalId, ts), { settings: NO_MARKERS });
    const other = await applyHumanReward(cwd, rewardInput(goalId, ts, { reward: '5' }), preview.preview_id, { settings: NO_MARKERS }).catch((error: unknown) => error);
    expect((other as RewardError).code).toBe('stale_preview');
  });
});

describe('reward agent boundary', () => {
  it('refuses apply under a Claude Code child session or without a terminal on stdin', () => {
    expect(applyRefusal({ CLAUDE_CODE_CHILD_SESSION: '1' }, true)).toEqual(expect.any(String));
    expect(applyRefusal({}, false)).toEqual(expect.any(String));
    expect(applyRefusal({ CLAUDE_CODE_CHILD_SESSION: '' }, true)).toBeNull();
    expect(applyRefusal({}, true)).toBeNull();
  });

  it('exits 2 from the command and writes no row when apply is run under a child session at a terminal', async () => {
    const { goalId, ts } = await startedGoal();
    const preview = await previewHumanReward(cwd, rewardInput(goalId, ts), { settings: NO_MARKERS });
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line?: unknown) => { errors.push(String(line)); });
    const previousChild = process.env.CLAUDE_CODE_CHILD_SESSION;
    const restoreTTY = setStdinIsTTY(true);
    process.env.CLAUDE_CODE_CHILD_SESSION = '1';
    try {
      await ultragoalCommand(['reward', 'apply', '--goal-id', goalId, '--target', ts, '--reward', '4', '--reason', 'green tests', '--preview-id', preview.preview_id]);
    } finally {
      restoreTTY();
      if (previousChild === undefined) delete process.env.CLAUDE_CODE_CHILD_SESSION;
      else process.env.CLAUDE_CODE_CHILD_SESSION = previousChild;
    }
    expect(process.exitCode).toBe(2);
    process.exitCode = undefined;
    expect(errors.join('\n')).toContain('CLAUDE_CODE_CHILD_SESSION is set');
    expect(existsSync(decisionsPath())).toBe(false);
  });
});

describe('reward apply from a terminal', () => {
  it('records the row through the command when stdin is a terminal and no child session is set', async () => {
    const { goalId, ts } = await startedGoal();
    const preview = await previewHumanReward(cwd, rewardInput(goalId, ts), { settings: NO_MARKERS });
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { lines.push(String(line)); });
    const previousChild = process.env.CLAUDE_CODE_CHILD_SESSION;
    delete process.env.CLAUDE_CODE_CHILD_SESSION;
    const restoreTTY = setStdinIsTTY(true);
    try {
      await ultragoalCommand(['reward', 'apply', '--goal-id', goalId, '--target', ts, '--reward', '4', '--reason', 'green tests', '--preview-id', preview.preview_id]);
    } finally {
      restoreTTY();
      if (previousChild !== undefined) process.env.CLAUDE_CODE_CHILD_SESSION = previousChild;
    }
    expect(process.exitCode).toBeUndefined();
    expect(lines).toContain(`ultragoal reward recorded: ${goalId} 4 (decisions.jsonl)`);
    expect(decisionRows()).toEqual([expect.objectContaining({ decision_kind: 'human_reward', goal_id: goalId, preview_id: preview.preview_id })]);
  });

  it('exits 1 and writes nothing when apply is given no --preview-id', async () => {
    const { goalId, ts } = await startedGoal();
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line?: unknown) => { errors.push(String(line)); });
    const restoreTTY = setStdinIsTTY(true);
    try {
      await ultragoalCommand(['reward', 'apply', '--goal-id', goalId, '--target', ts, '--reward', '4', '--reason', 'green tests']);
    } finally {
      restoreTTY();
    }
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    expect(errors.join('\n')).toContain('Missing --preview-id');
    expect(existsSync(decisionsPath())).toBe(false);
  });

  it('refuses a plan id that is a path', () => {
    expect(() => parseRewardArgs(['apply', '--plan-id', '../../outside', '--preview-id', 'abc'])).toThrow(/--plan-id/);
    expect(() => parseRewardArgs(['preview', '--plan-id', 'a/b'])).toThrow(/--plan-id/);
    expect(parseRewardArgs(['preview', '--plan-id', 'p1']).planId).toBe('p1');
  });
});

describe('reward ledger and lock', () => {
  it('skips a broken ledger line, so the preview still finds the goal start', async () => {
    const { goalId, ts } = await startedGoal();
    await appendFile(join(cwd, '.omc', 'ultragoal', 'ledger.jsonl'), '{"event":\n');
    const preview = await previewHumanReward(cwd, rewardInput(goalId, ts), { settings: NO_MARKERS });
    expect(preview.goal_id).toBe(goalId);
  });

  it('refuses apply while the lock file of the decisions file exists, and appends nothing', async () => {
    const { goalId, ts } = await startedGoal();
    const preview = await previewHumanReward(cwd, rewardInput(goalId, ts), { settings: NO_MARKERS });
    await writeFile(`${decisionsPath()}.lock`, '');
    const refused = await applyHumanReward(cwd, rewardInput(goalId, ts), preview.preview_id, { settings: NO_MARKERS }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RewardError);
    expect(existsSync(decisionsPath())).toBe(false);
    expect(existsSync(`${decisionsPath()}.lock`)).toBe(true);
  });

  it('removes its lock file after a successful apply', async () => {
    const { goalId, ts } = await startedGoal();
    const preview = await previewHumanReward(cwd, rewardInput(goalId, ts), { settings: NO_MARKERS });
    await applyHumanReward(cwd, rewardInput(goalId, ts), preview.preview_id, { settings: NO_MARKERS });
    expect(existsSync(`${decisionsPath()}.lock`)).toBe(false);
    expect(decisionRows()).toHaveLength(1);
  });
});

describe('reward status line', () => {
  it('lists the reward in the text output of omc ultragoal status', async () => {
    const { goalId, ts } = await startedGoal();
    const preview = await previewHumanReward(cwd, rewardInput(goalId, ts), { settings: NO_MARKERS });
    await applyHumanReward(cwd, rewardInput(goalId, ts), preview.preview_id, { settings: NO_MARKERS });
    const rewards = await readHumanRewards(cwd);
    expect(rewards).toEqual([expect.objectContaining({ goal_id: goalId, reward: 4, reason_summary: 'green tests' })]);

    const lines: string[] = [];
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { lines.push(String(line)); });
    await ultragoalCommand(['status']);
    expect(lines).toContain(`human reward ${goalId}: 4 (green tests)`);
  });
});
