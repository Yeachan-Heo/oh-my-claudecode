import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkpointUltragoal, createUltragoalPlan, startNextUltragoal } from '../artifacts.js';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { runCheck } from '../../../scripts/lib/finalize-receipts.mjs';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

const cleanup: string[] = [];

afterEach(() => {
  delete process.env.OMC_FINALIZE;
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function cleanQualityGate(): object {
  return {
    aiSlopCleaner: { status: 'passed', evidence: 'ai-slop-cleaner ran on changed files' },
    verification: { status: 'passed', commands: ['npm test'], evidence: 'tests passed after cleaner' },
    codeReview: { recommendation: 'APPROVE', architectStatus: 'CLEAR', evidence: 'code-reviewer approved with CLEAR architecture' },
  };
}

// A repository with a committed finalize section and one final ultragoal story, started and ready to complete.
// The .omc state directory is ignored, as in a real repository.
async function startedFinalGoal(
  commands: Array<{ name: string; run: string; lane?: string }> = [{ name: 'unit', run: 'true', lane: 'unit' }],
): Promise<{ cwd: string; goalId: string; objective: string }> {
  const cwd = mkdtempSync(join(tmpdir(), 'omc-ultragoal-finalize-gate-'));
  cleanup.push(cwd);
  const git = (args: string[]) => execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV } });
  git(['init', '-q', '-b', 'main']);
  writeFileSync(join(cwd, '.gitignore'), '.omc/\n');
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  writeFileSync(join(cwd, '.claude', 'omc.jsonc'), JSON.stringify({ finalize: { commands } }));
  git(['add', '.gitignore', '.claude/omc.jsonc']);
  git(['commit', '-q', '-m', 'finalize section']);
  await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'Final', objective: 'Complete final milestone.' }] });
  const started = await startNextUltragoal(cwd);
  return { cwd, goalId: started.goal!.id, objective: started.plan.claudeObjective! };
}

function completeWith(cwd: string, goalId: string, objective: string) {
  return checkpointUltragoal(cwd, {
    goalId,
    status: 'complete',
    evidence: 'final gates passed',
    claudeGoal: { goal: { objective, status: 'complete' } },
    qualityGate: cleanQualityGate(),
  });
}

describe('ultragoal final checkpoint and the finalize receipts', () => {
  it('refuses completion with OMC_FINALIZE on and names the command without a receipt', async () => {
    const { cwd, goalId, objective } = await startedFinalGoal();
    process.env.OMC_FINALIZE = '1';
    await expect(completeWith(cwd, goalId, objective)).rejects.toThrow(/command unit has no valid receipt for HEAD/);
  });

  it('refuses completion when a command without a lane has no receipt, even on a clean default-branch tree', async () => {
    const { cwd, goalId, objective } = await startedFinalGoal([
      { name: 'unit', run: 'true', lane: 'unit' },
      { name: 'build', run: 'true' },
    ]);
    process.env.OMC_FINALIZE = '1';
    await runCheck({ name: 'unit', run: 'true', lane: 'unit' }, { cwd, omcRoot: join(cwd, '.omc') });
    await expect(completeWith(cwd, goalId, objective)).rejects.toThrow(/command build has no valid receipt for HEAD/);
  });

  it('completes with OMC_FINALIZE on once every configured command has a receipt for HEAD', async () => {
    const { cwd, goalId, objective } = await startedFinalGoal();
    process.env.OMC_FINALIZE = '1';
    await runCheck({ name: 'unit', run: 'true', lane: 'unit' }, { cwd, omcRoot: join(cwd, '.omc') });
    const plan = await completeWith(cwd, goalId, objective);
    expect(plan.goals[0]?.status).toBe('complete');
  });

  it('is unchanged with OMC_FINALIZE off: completion does not look at receipts', async () => {
    const { cwd, goalId, objective } = await startedFinalGoal();
    const plan = await completeWith(cwd, goalId, objective);
    expect(plan.goals[0]?.status).toBe('complete');
  });
});
