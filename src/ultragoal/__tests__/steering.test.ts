import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import {
  checkpointUltragoal,
  createUltragoalPlan,
  isUltragoalDone,
  readUltragoalPlan,
  startNextUltragoal,
  steerUltragoal,
  summarizeUltragoalPlan,
} from '../artifacts.js';

async function withTempRepo<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'omc-ultragoal-steer-'));
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const originalStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  clearWorktreeCache();
  try {
    return await run(cwd);
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    if (originalStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = originalStateDir;
    clearWorktreeCache();
    await rm(cwd, { recursive: true, force: true });
  }
}

async function ledgerEvents(cwd: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

const ONE_GOAL = [{ title: 'First', objective: 'Complete first milestone.' }];

function cleanQualityGate(): object {
  return {
    aiSlopCleaner: { status: 'passed', evidence: 'ai-slop-cleaner ran on changed files' },
    verification: { status: 'passed', commands: ['npm test'], evidence: 'tests passed after cleaner' },
    codeReview: { recommendation: 'APPROVE', architectStatus: 'CLEAR', evidence: 'code-reviewer approved with CLEAR architecture' },
  };
}

// Completes the goal that is in progress; the aggregate /goal stays active while earlier stories complete.
async function completeActiveGoal(cwd: string, evidence: string, options: { final?: boolean } = {}): Promise<void> {
  const plan = await readUltragoalPlan(cwd);
  const active = plan.goals.find((goal) => goal.status === 'in_progress')!;
  await checkpointUltragoal(cwd, {
    goalId: active.id,
    status: 'complete',
    evidence,
    claudeGoal: { goal: { objective: plan.claudeObjective, status: 'active' } },
    qualityGate: options.final ? cleanQualityGate() : undefined,
  });
}

describe('ultragoal steer ceiling (OMC_ULTRAGOAL_MAX_STEER_GOALS)', () => {
  const CEILING_ENV = 'OMC_ULTRAGOAL_MAX_STEER_GOALS';
  let originalCeiling: string | undefined;

  beforeEach(() => {
    originalCeiling = process.env[CEILING_ENV];
    delete process.env[CEILING_ENV];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalCeiling === undefined) delete process.env[CEILING_ENV];
    else process.env[CEILING_ENV] = originalCeiling;
  });

  const addSubgoal = (cwd: string, index: number) => steerUltragoal(cwd, {
    kind: 'add_subgoal',
    title: `Extra ${index}`,
    objective: `Do extra step ${index}.`,
    evidence: 'review found a gap',
    rationale: 'needed for the brief',
  });

  it('has no steering ceiling when the variable is unset', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });
      for (let index = 1; index <= 11; index += 1) {
        expect((await addSubgoal(cwd, index)).accepted).toBe(true);
      }

      expect((await readUltragoalPlan(cwd)).goals).toHaveLength(12);
    });
  });

  it('counts split children and refuses the sixth split of two children, naming the variable', async () => {
    process.env[CEILING_ENV] = '10';
    await withTempRepo(async (cwd) => {
      const goals = Array.from({ length: 6 }, (_, index) => ({ title: `Goal ${index + 1}`, objective: `Finish goal ${index + 1}.` }));
      await createUltragoalPlan(cwd, { brief: 'brief', goals });
      const split = (index: number) => steerUltragoal(cwd, {
        kind: 'split_subgoal',
        goalId: `G00${index}-goal-${index}`,
        children: [{ title: `Part ${index} a`, objective: 'Do part a.' }, { title: `Part ${index} b`, objective: 'Do part b.' }],
        evidence: 'the goal covers two checks', rationale: 'split for review',
      });
      for (let index = 1; index <= 5; index += 1) {
        expect((await split(index)).accepted).toBe(true);
      }

      const goalsBefore = (await readUltragoalPlan(cwd)).goals.length;
      const refused = await split(6);
      expect(refused.accepted).toBe(false);
      expect(refused.reasons.join(' ')).toContain('OMC_ULTRAGOAL_MAX_STEER_GOALS');
      expect((await readUltragoalPlan(cwd)).goals).toHaveLength(goalsBefore);
      expect((await ledgerEvents(cwd)).filter((entry) => entry.event === 'steering_rejected')).toHaveLength(1);
    });
  });

  it('treats a negative ceiling as invalid, warns once and sets no ceiling', async () => {
    process.env[CEILING_ENV] = '-1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });
      for (let index = 1; index <= 11; index += 1) {
        expect((await addSubgoal(cwd, index)).accepted).toBe(true);
      }
    });
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0]?.[0])).toContain(CEILING_ENV);
  });

  it('honours an explicit ceiling and 0 as no ceiling', async () => {
    process.env[CEILING_ENV] = '2';
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });
      await addSubgoal(cwd, 1);
      await addSubgoal(cwd, 2);
      const refused = await addSubgoal(cwd, 3);
      expect(refused.accepted).toBe(false);
      expect(refused.reasons.join(' ')).toContain('OMC_ULTRAGOAL_MAX_STEER_GOALS=2');
      // The refused steer leaves the plan at the two accepted subgoals plus the original goal, and writes one rejection row.
      expect((await readUltragoalPlan(cwd)).goals).toHaveLength(3);
      expect((await ledgerEvents(cwd)).filter((entry) => entry.event === 'steering_rejected')).toHaveLength(1);
    });
    process.env[CEILING_ENV] = '0';
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });
      for (let index = 1; index <= 12; index += 1) await addSubgoal(cwd, index);
      expect((await readUltragoalPlan(cwd)).goals).toHaveLength(13);
    });
  });
});

describe('ultragoal steer: split, reorder, revise and mark-blocked', () => {
  it('split_subgoal supersedes a pending goal and the first replacement starts next', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });

      const result = await steerUltragoal(cwd, {
        kind: 'split_subgoal',
        goalId: 'G001-first',
        children: [{ title: 'Part A', objective: 'Do part A.' }, { title: 'Part B', objective: 'Do part B.' }],
        evidence: 'the goal covers two independent checks',
        rationale: 'each check can fail on its own',
      });

      expect(result.accepted).toBe(true);
      const plan = await readUltragoalPlan(cwd);
      const source = plan.goals.find((goal) => goal.id === 'G001-first');
      expect(source?.steeringStatus).toBe('superseded');
      expect(source?.status).toBe('pending');
      const children = plan.goals.filter((goal) => goal.id !== 'G001-first');
      expect(children.map((goal) => goal.status)).toEqual(['pending', 'pending']);
      expect(source?.supersededBy).toEqual(children.map((goal) => goal.id));
      expect(children.every((goal) => goal.supersedes?.[0] === 'G001-first')).toBe(true);
      const next = await startNextUltragoal(cwd);
      expect(next.goal?.id).toBe(children[0]?.id);
    });
  });

  it('split_subgoal refuses a goal that is in progress', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });
      await startNextUltragoal(cwd);

      const result = await steerUltragoal(cwd, {
        kind: 'split_subgoal',
        goalId: 'G001-first',
        children: [{ title: 'Part A', objective: 'Do part A.' }],
        evidence: 'scope', rationale: 'split',
      });

      expect(result.accepted).toBe(false);
      expect(result.reasons.join(' ')).toMatch(/can only target a pending goal/);
      expect((await readUltragoalPlan(cwd)).goals).toHaveLength(1);
    });
  });

  it('reorder_pending moves the listed pending goals first and refuses a complete goal', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        goals: [
          { title: 'Alpha', objective: 'Finish alpha.' },
          { title: 'Beta', objective: 'Finish beta.' },
          { title: 'Gamma', objective: 'Finish gamma.' },
        ],
      });
      await startNextUltragoal(cwd);
      await completeActiveGoal(cwd, 'alpha finished');

      const refused = await steerUltragoal(cwd, {
        kind: 'reorder_pending', order: ['G002-beta', 'G001-alpha'], evidence: 'priority', rationale: 'beta first',
      });
      expect(refused.accepted).toBe(false);
      expect(refused.reasons.join(' ')).toMatch(/G001-alpha/);

      const accepted = await steerUltragoal(cwd, {
        kind: 'reorder_pending', order: ['G003-gamma', 'G002-beta'], evidence: 'priority', rationale: 'gamma before beta',
      });
      expect(accepted.accepted).toBe(true);
      const plan = await readUltragoalPlan(cwd);
      expect(plan.goals.map((goal) => goal.id)).toEqual(['G001-alpha', 'G003-gamma', 'G002-beta']);
      expect((await startNextUltragoal(cwd)).goal?.id).toBe('G003-gamma');
    });
  });

  it('revise_pending_wording changes the title and objective and keeps the goal id', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });

      const result = await steerUltragoal(cwd, {
        kind: 'revise_pending_wording',
        goalId: 'G001-first',
        title: 'First, with the edge cases',
        objective: 'Complete the first milestone including edge cases.',
        evidence: 'wording hides the edge cases', rationale: 'make the scope explicit',
      });

      expect(result.accepted).toBe(true);
      const goal = (await readUltragoalPlan(cwd)).goals[0];
      expect(goal?.id).toBe('G001-first');
      expect(goal?.title).toBe('First, with the edge cases');
      expect(goal?.objective).toBe('Complete the first milestone including edge cases.');
    });
  });

  it('mark_blocked_superseded with a replacement supersedes the goal and the replacement is scheduled', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });

      const result = await steerUltragoal(cwd, {
        kind: 'mark_blocked_superseded',
        goalId: 'G001-first',
        children: [{ title: 'First retry', objective: 'Retry the first milestone without the blocked dependency.' }],
        evidence: 'the dependency is unavailable', rationale: 'replace with a path that avoids it',
      });

      expect(result.accepted).toBe(true);
      const plan = await readUltragoalPlan(cwd);
      expect(plan.goals[0]?.steeringStatus).toBe('superseded');
      expect(plan.goals[1]?.status).toBe('pending');
      expect((await startNextUltragoal(cwd)).goal?.id).toBe(plan.goals[1]?.id);
    });
  });

  it('mark_blocked_superseded without a replacement blocks the goal, and unblock_goal on the user decision makes it schedulable again', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });

      await steerUltragoal(cwd, {
        kind: 'mark_blocked_superseded',
        goalId: 'G001-first',
        evidence: 'no path forward', rationale: 'stop until the user decides',
      });

      let plan = await readUltragoalPlan(cwd);
      expect(plan.goals[0]?.steeringStatus).toBe('blocked');
      expect(summarizeUltragoalPlan(plan).steeringBlocked).toBe(1);
      expect(isUltragoalDone(plan)).toBe(false);
      expect(plan.resolved).toBe(false);
      expect((await startNextUltragoal(cwd)).goal).toBeNull();

      const unblocked = await steerUltragoal(cwd, {
        kind: 'unblock_goal',
        goalId: 'G001-first',
        evidence: 'the user supplied the staging credential', rationale: 'the user decided to continue',
      });
      expect(unblocked.accepted).toBe(true);
      plan = await readUltragoalPlan(cwd);
      expect(plan.goals[0]?.steeringStatus).toBeUndefined();
      expect(summarizeUltragoalPlan(plan).steeringBlocked).toBe(0);
      expect((await startNextUltragoal(cwd)).goal?.id).toBe('G001-first');
      await completeActiveGoal(cwd, 'first milestone done with validation passed', { final: true });
      expect(isUltragoalDone(await readUltragoalPlan(cwd))).toBe(true);
    });
  });

  it('unblock_goal is refused for a goal that steering did not block', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });

      const result = await steerUltragoal(cwd, {
        kind: 'unblock_goal',
        goalId: 'G001-first',
        evidence: 'the user supplied the staging credential', rationale: 'the user decided to continue',
      });

      expect(result.accepted).toBe(false);
      expect(result.reasons.join(' ')).toMatch(/unblock_goal can only target a goal blocked by steering/);
      expect((await readUltragoalPlan(cwd)).goals[0]?.steeringStatus).toBeUndefined();
    });
  });

  it('a plan whose superseded goals are resolved by their replacements is done and writes resolved true', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        goals: [
          { title: 'First', objective: 'Complete first milestone.' },
          { title: 'Second', objective: 'Complete second milestone.' },
          { title: 'Third', objective: 'Complete third milestone.' },
        ],
      });
      await startNextUltragoal(cwd);
      await completeActiveGoal(cwd, 'first milestone done');
      await steerUltragoal(cwd, {
        kind: 'split_subgoal',
        goalId: 'G002-second',
        children: [{ title: 'Second a', objective: 'Complete second a.' }, { title: 'Second b', objective: 'Complete second b.' }],
        evidence: 'second covers two checks', rationale: 'split for review',
      });
      await startNextUltragoal(cwd);
      await completeActiveGoal(cwd, 'second a done');
      await startNextUltragoal(cwd);
      await completeActiveGoal(cwd, 'second b done');
      await steerUltragoal(cwd, {
        kind: 'mark_blocked_superseded',
        goalId: 'G003-third',
        children: [{ title: 'Third a', objective: 'Complete third a.' }],
        evidence: 'third is blocked by a missing service', rationale: 'replace with the service-free path',
      });
      expect((await startNextUltragoal(cwd)).goal?.id).toBe('G006-third-a');
      await completeActiveGoal(cwd, 'third a done with validation passed', { final: true });

      const plan = await readUltragoalPlan(cwd);
      expect(isUltragoalDone(plan)).toBe(true);
      const goalsJson = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as { resolved?: boolean };
      expect(goalsJson.resolved).toBe(true);
      const accepted = (await ledgerEvents(cwd)).filter((entry) => entry.event === 'steering_accepted');
      expect(accepted).toHaveLength(2);
      expect(plan.goals.filter((goal) => goal.steeringStatus === 'superseded').map((goal) => goal.id)).toEqual(['G002-second', 'G003-third']);
    });
  });
});

describe('ultragoal steer', () => {
  it('add_subgoal with evidence and rationale appends a pending goal and one steering_accepted entry', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });

      const result = await steerUltragoal(cwd, {
        kind: 'add_subgoal',
        title: 'Cover the empty input',
        objective: 'Add a test for the empty input case.',
        evidence: 'review found no test for empty input',
        rationale: 'the brief requires every input case',
      });

      expect(result.accepted).toBe(true);
      const plan = await readUltragoalPlan(cwd);
      expect(plan.goals).toHaveLength(2);
      expect(plan.goals[1]?.status).toBe('pending');
      expect(plan.goals[1]?.objective).toBe('Add a test for the empty input case.');
      const accepted = (await ledgerEvents(cwd)).filter((entry) => entry.event === 'steering_accepted');
      expect(accepted).toHaveLength(1);
      expect(accepted[0]?.goalId).toBe(plan.goals[1]?.id);
    });
  });

  it('without a rationale the plan does not change and a steering_rejected entry is written', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });

      const result = await steerUltragoal(cwd, {
        kind: 'add_subgoal',
        title: 'Cover the empty input',
        objective: 'Add a test for the empty input case.',
        evidence: 'review found no test for empty input',
      });

      expect(result.accepted).toBe(false);
      expect(result.reasons.join(' ')).toMatch(/rationale/);
      const plan = await readUltragoalPlan(cwd);
      expect(plan.goals).toHaveLength(1);
      const events = await ledgerEvents(cwd);
      expect(events.filter((entry) => entry.event === 'steering_rejected')).toHaveLength(1);
      expect(events.filter((entry) => entry.event === 'steering_accepted')).toHaveLength(0);
    });
  });

  it('annotate_ledger writes a steering_accepted entry and leaves the goals unchanged', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: ONE_GOAL });

      const result = await steerUltragoal(cwd, {
        kind: 'annotate_ledger',
        evidence: 'the upstream service returned a retryable error',
        rationale: 'record the retry for the audit trail',
      });

      expect(result.accepted).toBe(true);
      const plan = await readUltragoalPlan(cwd);
      expect(plan.goals).toHaveLength(1);
      const accepted = (await ledgerEvents(cwd)).filter((entry) => entry.event === 'steering_accepted');
      expect(accepted).toHaveLength(1);
      expect(accepted[0]?.steeringKind).toBe('annotate_ledger');
    });
  });
});
