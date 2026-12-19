import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import {
  createUltragoalPlan,
  readUltragoalPlan,
  recordUserBlocker,
  startNextUltragoal,
  ultragoalLedgerPath,
} from '../artifacts.js';

const EVIDENCE = 'the deploy key for the staging account is required and only the user can supply it';

async function withTempRepo<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'omc-ultragoal-blocker-'));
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

async function ledgerRows(path: string): Promise<Array<Record<string, unknown>>> {
  return (await readFile(path, 'utf-8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('recordUserBlocker', () => {
  it('appends one goal_user_blocked row mid-run and leaves the goal status unchanged', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        goals: [
          { title: 'First', objective: 'Complete first milestone.' },
          { title: 'Second', objective: 'Complete second milestone.' },
          { title: 'Third', objective: 'Complete third milestone.' },
        ],
      });
      const started = await startNextUltragoal(cwd);
      const goalId = started.goal?.id ?? '';
      const before = await ledgerRows(ultragoalLedgerPath(cwd));

      const result = await recordUserBlocker(cwd, { goalId, evidence: `  ${EVIDENCE}  ` });

      expect(result.goal.status).toBe('in_progress');
      expect((await readUltragoalPlan(cwd)).goals.find((goal) => goal.id === goalId)?.status).toBe('in_progress');
      const after = await ledgerRows(ultragoalLedgerPath(cwd));
      expect(after.length).toBe(before.length + 1);
      expect(after[after.length - 1]).toMatchObject({ event: 'goal_user_blocked', goalId, evidence: EVIDENCE });
      expect(typeof after[after.length - 1]?.ts).toBe('string');
    });
  });

  it('rejects evidence shorter than 20 characters after trimming and writes nothing', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'First', objective: 'Complete first milestone.' }] });
      const started = await startNextUltragoal(cwd);
      const before = await readFile(ultragoalLedgerPath(cwd), 'utf-8');

      await expect(recordUserBlocker(cwd, { goalId: started.goal?.id ?? '', evidence: '   x   ' })).rejects.toThrow(/at least 20 characters/);
      expect(await readFile(ultragoalLedgerPath(cwd), 'utf-8')).toBe(before);
    });
  });

  it('rejects an unknown goal id', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'First', objective: 'Complete first milestone.' }] });
      await expect(recordUserBlocker(cwd, { goalId: 'G999-missing', evidence: EVIDENCE })).rejects.toThrow(/Unknown ultragoal id: G999-missing/);
    });
  });

  it('writes the row to the ledger of the plan named by planId', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        planId: 'alpha',
        goals: [{ title: 'First', objective: 'Complete first milestone.' }],
      });
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        planId: 'beta',
        goals: [{ title: 'Other', objective: 'Complete other milestone.' }],
      });
      const started = await startNextUltragoal(cwd, { planId: 'alpha' });

      await recordUserBlocker(cwd, { goalId: started.goal?.id ?? '', evidence: EVIDENCE, planId: 'alpha' });

      const alpha = await ledgerRows(ultragoalLedgerPath(cwd, 'alpha'));
      expect(alpha[alpha.length - 1]).toMatchObject({ event: 'goal_user_blocked' });
      const beta = await readFile(ultragoalLedgerPath(cwd, 'beta'), 'utf-8');
      expect(beta).not.toContain('goal_user_blocked');
    });
  });
});
