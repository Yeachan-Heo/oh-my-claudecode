import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeRun } from '../../cli/commands/finalize.js';
import { checkpointUltragoal, createUltragoalPlan, startNextUltragoal } from '../artifacts.js';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { repoState } from '../../../scripts/lib/finalize-receipts.mjs';

// The review file of the repository, in its own state directory under the repository's .omc.
function reviewFile(cwd: string): string {
  return join(repoState(cwd, join(cwd, '.omc')).dir, 'review.json');
}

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

async function repoWithFinalGoal(): Promise<string> {
  const cwd = mkdtempSync(join(tmpdir(), 'omc-ultragoal-review-'));
  cleanup.push(cwd);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
  writeFileSync(join(cwd, 'README.md'), 'start\n');
  execFileSync('git', ['add', 'README.md'], { cwd });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd, env: { ...process.env, ...GIT_ENV } });
  await createUltragoalPlan(cwd, {
    brief: 'brief',
    goals: [{ title: 'Final', objective: 'Complete final milestone.' }],
  });
  return cwd;
}

async function completeFinalGoal(cwd: string): Promise<void> {
  const started = await startNextUltragoal(cwd);
  await checkpointUltragoal(cwd, {
    goalId: started.goal!.id,
    status: 'complete',
    evidence: 'final gates passed',
    claudeGoal: { goal: { objective: started.plan.claudeObjective!, status: 'complete' } },
    qualityGate: cleanQualityGate(),
  });
}

describe('ultragoal checkpoint from a subdirectory of the repository', () => {
  it('reads the finalize receipts of the repository and records its review there', async () => {
    const cwd = await repoWithFinalGoal();
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'omc.jsonc'), JSON.stringify({ finalize: { commands: [{ name: 'unit', run: 'true', lane: 'unit' }] } }));
    execFileSync('git', ['add', '.claude/omc.jsonc'], { cwd });
    execFileSync('git', ['commit', '-q', '-m', 'finalize section'], { cwd, env: { ...process.env, ...GIT_ENV } });
    expect(await finalizeRun({ cwd, out: () => undefined })).toBe(0);
    const sub = join(cwd, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    process.env.OMC_FINALIZE = '1';
    await completeFinalGoal(sub);
    const review = JSON.parse(readFileSync(reviewFile(cwd), 'utf8'));
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
    expect(review).toMatchObject({ head, verdict: 'APPROVE', source: 'ultragoal-checkpoint' });
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });
});

describe('ultragoal checkpoint review receipt', () => {
  it('a clean final checkpoint records an APPROVE review for HEAD when OMC_FINALIZE is on', async () => {
    const cwd = await repoWithFinalGoal();
    process.env.OMC_FINALIZE = '1';
    await completeFinalGoal(cwd);
    const review = JSON.parse(readFileSync(reviewFile(cwd), 'utf8'));
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
    expect(review).toMatchObject({ head, verdict: 'APPROVE', kind: 'approval', source: 'ultragoal-checkpoint' });
  });

  it('without OMC_FINALIZE the checkpoint writes no finalize receipt', async () => {
    const cwd = await repoWithFinalGoal();
    await completeFinalGoal(cwd);
    expect(existsSync(reviewFile(cwd))).toBe(false);
  });
});
