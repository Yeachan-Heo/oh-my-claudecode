import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { createUltragoalPlan, readUltragoalPlan, steerUltragoal } from '../artifacts.js';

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
