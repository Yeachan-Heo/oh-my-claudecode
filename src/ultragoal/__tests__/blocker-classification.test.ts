import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import {
  classifyBlocker,
  createUltragoalPlan,
  lastBlockerClassification,
  startNextUltragoal,
  steerUltragoal,
} from '../artifacts.js';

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

describe('ultragoal blocker classification', () => {
  it('records the classification for the active goal and reports it as current', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'First', objective: 'Complete first milestone.' }] });
      await startNextUltragoal(cwd);

      const result = await classifyBlocker(cwd, {
        classification: 'human_blocked',
        evidence: 'the deploy key for the staging host is missing',
      });

      expect(result.goal.id).toBe('G001-first');
      expect(await lastBlockerClassification(cwd)).toMatchObject({
        classification: 'human_blocked',
        goalId: 'G001-first',
        evidence: 'the deploy key for the staging host is missing',
        valid: true,
      });
    });
  });

  it('a later steering entry makes the classification stale without deleting it', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'First', objective: 'Complete first milestone.' }] });
      await startNextUltragoal(cwd);
      await classifyBlocker(cwd, { classification: 'resolvable', evidence: 'the test fixture can be regenerated' });

      await steerUltragoal(cwd, { kind: 'annotate_ledger', evidence: 'fixture regenerated', rationale: 'record the fix' });

      expect(await lastBlockerClassification(cwd)).toMatchObject({ classification: 'resolvable', valid: false });
    });
  });

  it('refuses a classification when no ultragoal is active', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'First', objective: 'Complete first milestone.' }] });

      await expect(classifyBlocker(cwd, { classification: 'resolvable', evidence: 'no goal has started yet' })).rejects.toThrow(/active ultragoal/);
    });
  });

  it('refuses an unknown classification value', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'First', objective: 'Complete first milestone.' }] });
      await startNextUltragoal(cwd);

      await expect(classifyBlocker(cwd, { classification: 'maybe', evidence: 'unclear blocker' })).rejects.toThrow(/resolvable or human_blocked/);
    });
  });
});
