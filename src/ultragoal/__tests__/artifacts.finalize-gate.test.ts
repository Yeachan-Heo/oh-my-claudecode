import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

// Starts a story branch from the default branch and commits one file on it.
function commitOnStoryBranch(cwd: string, file: string): void {
  const git = (args: string[]) => execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV } });
  git(['checkout', '-q', '-b', 'story']);
  mkdirSync(join(cwd, dirname(file)), { recursive: true });
  writeFileSync(join(cwd, file), 'change\n');
  git(['add', file]);
  git(['commit', '-q', '-m', `story change ${file}`]);
}

const LANED_AND_UNLANED = [
  { name: 'unit', run: 'true', lane: 'unit' },
  { name: 'build', run: 'true' },
];

describe('the checkpoint requires the laned commands of the lanes the committed change touches', () => {
  it('a docs-only story skips the laned unit command: the unlaned build receipt is enough', async () => {
    const { cwd, goalId, objective } = await startedFinalGoal(LANED_AND_UNLANED);
    commitOnStoryBranch(cwd, 'docs/NOTES.md');
    process.env.OMC_FINALIZE = '1';
    await runCheck({ name: 'build', run: 'true' }, { cwd, omcRoot: join(cwd, '.omc') });
    const plan = await completeWith(cwd, goalId, objective);
    expect(plan.goals[0]?.status).toBe('complete');
  });

  it('a docs-only story is still refused without the unlaned build receipt', async () => {
    const { cwd, goalId, objective } = await startedFinalGoal(LANED_AND_UNLANED);
    commitOnStoryBranch(cwd, 'docs/NOTES.md');
    process.env.OMC_FINALIZE = '1';
    await expect(completeWith(cwd, goalId, objective)).rejects.toThrow(/command build has no valid receipt for HEAD/);
  });

  it('a story that changes code requires the unit command of its lane and is refused without it', async () => {
    const { cwd, goalId, objective } = await startedFinalGoal(LANED_AND_UNLANED);
    commitOnStoryBranch(cwd, 'src/feature.ts');
    process.env.OMC_FINALIZE = '1';
    await runCheck({ name: 'build', run: 'true' }, { cwd, omcRoot: join(cwd, '.omc') });
    await expect(completeWith(cwd, goalId, objective)).rejects.toThrow(/command unit has no valid receipt for HEAD/);
  });

  it('a story that changes code completes once the unit command has a receipt for HEAD too', async () => {
    const { cwd, goalId, objective } = await startedFinalGoal(LANED_AND_UNLANED);
    commitOnStoryBranch(cwd, 'src/feature.ts');
    process.env.OMC_FINALIZE = '1';
    await runCheck({ name: 'unit', run: 'true', lane: 'unit' }, { cwd, omcRoot: join(cwd, '.omc') });
    await runCheck({ name: 'build', run: 'true' }, { cwd, omcRoot: join(cwd, '.omc') });
    const plan = await completeWith(cwd, goalId, objective);
    expect(plan.goals[0]?.status).toBe('complete');
  });
});

describe('the checkpoint refuses lanes that select no finalize command', () => {
  it('a docs-only story has the qa lane, which no command of the section covers, and is refused', async () => {
    const { cwd, goalId, objective } = await startedFinalGoal();
    commitOnStoryBranch(cwd, 'docs/NOTES.md');
    process.env.OMC_FINALIZE = '1';
    await expect(completeWith(cwd, goalId, objective)).rejects.toThrow(/no command in the finalize section covers them/);
  });
});

describe('the refusal for an uncovered lane names the way out', () => {
  it('tells the owner to add a command without a lane, or one for those lanes', async () => {
    const { cwd, goalId, objective } = await startedFinalGoal();
    commitOnStoryBranch(cwd, 'docs/NOTES.md');
    process.env.OMC_FINALIZE = '1';
    await expect(completeWith(cwd, goalId, objective)).rejects.toThrow(/Add a command without a lane, or one for these lanes, to the finalize section of \.claude\/omc\.jsonc/);
  });
});

// A repository with a committed finalize section and one aggregate story whose brief is split into 136 microgoals, as in the
// aggregate reconciliation tests of artifacts.test.ts. The Claude /goal snapshot completes the task objective.
async function startedAggregatePlan(): Promise<{ cwd: string; goalId: string; objective: string }> {
  const cwd = mkdtempSync(join(tmpdir(), 'omc-ultragoal-aggregate-finalize-'));
  cleanup.push(cwd);
  const git = (args: string[]) => execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV } });
  git(['init', '-q', '-b', 'main']);
  writeFileSync(join(cwd, '.gitignore'), '.omc/\n');
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  writeFileSync(join(cwd, '.claude', 'omc.jsonc'), JSON.stringify({ finalize: { commands: [{ name: 'unit', run: 'true', lane: 'unit' }] } }));
  git(['add', '.gitignore', '.claude/omc.jsonc']);
  git(['commit', '-q', '-m', 'finalize section']);
  const objective = 'Implement the reconciler fix described in the approved ultragoal brief.';
  await createUltragoalPlan(cwd, {
    brief: objective,
    goals: Array.from({ length: 136 }, (_, index) => ({ title: `Micro goal ${index + 1}`, objective: `Synthetic bookkeeping slice ${index + 1}.` })),
  });
  const started = await startNextUltragoal(cwd);
  return { cwd, goalId: started.goal!.id, objective };
}

function aggregateWith(cwd: string, goalId: string, objective: string) {
  return checkpointUltragoal(cwd, {
    goalId,
    status: 'complete',
    evidence: `Actual planned work done for .omc/ultragoal/goals.json ${goalId}; validation complete; reviews clean.`,
    claudeGoal: { goal: { objective, status: 'complete' } },
    qualityGate: cleanQualityGate(),
  });
}

describe('an aggregate completion needs the finalize receipts too', () => {
  it('is refused with OMC_FINALIZE on and no receipt for HEAD', async () => {
    const { cwd, goalId, objective } = await startedAggregatePlan();
    process.env.OMC_FINALIZE = '1';
    await expect(aggregateWith(cwd, goalId, objective)).rejects.toThrow(/command unit has no valid receipt for HEAD/);
  });

  it('completes with OMC_FINALIZE on once the command has a receipt for HEAD', async () => {
    const { cwd, goalId, objective } = await startedAggregatePlan();
    process.env.OMC_FINALIZE = '1';
    await runCheck({ name: 'unit', run: 'true', lane: 'unit' }, { cwd, omcRoot: join(cwd, '.omc') });
    const plan = await aggregateWith(cwd, goalId, objective);
    expect(plan.aggregateCompletion?.status).toBe('complete');
  });
});

describe('an unreadable project config', () => {
  it('refuses the final completion with the parse error instead of passing with no section', async () => {
    const { cwd, goalId, objective } = await startedFinalGoal();
    writeFileSync(join(cwd, '.claude', 'omc.jsonc'), '{ "finalize": ');
    process.env.OMC_FINALIZE = '1';
    await expect(completeWith(cwd, goalId, objective)).rejects.toThrow(/cannot be read/);
  });
});
