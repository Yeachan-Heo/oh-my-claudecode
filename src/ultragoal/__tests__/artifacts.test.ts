import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import {
  addUltragoalGoal,
  buildClaudeGoalInstruction,
  checkpointUltragoal,
  createUltragoalPlan,
  deriveGoalCandidates,
  isUltragoalDone,
  readUltragoalPlan,
  recordFinalReviewBlockers,
  startNextUltragoal,
  ultragoalDir,
  ULTRAGOAL_DONE_LINE,
} from '../artifacts.js';

async function withTempRepo<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'omc-ultragoal-'));
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const originalStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  try {
    return await run(cwd);
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    if (originalStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = originalStateDir;
    await rm(cwd, { recursive: true, force: true });
  }
}

function cleanQualityGate(): object {
  return {
    aiSlopCleaner: { status: 'passed', evidence: 'ai-slop-cleaner ran on changed files' },
    verification: { status: 'passed', commands: ['npm test'], evidence: 'tests passed after cleaner' },
    codeReview: { recommendation: 'APPROVE', architectStatus: 'CLEAR', evidence: 'code-reviewer approved with CLEAR architecture' },
  };
}

describe('ultragoal artifacts', () => {
  it('creates brief, goals, and ledger artifacts under .omc/ultragoal', async () => {
    await withTempRepo(async (cwd) => {
      const plan = await createUltragoalPlan(cwd, {
        brief: '- Build the CLI\n- Add tests\n- Write docs',
        now: new Date('2026-05-04T10:00:00Z'),
      });

      expect(plan.goals.length).toBe(3);
      expect(plan.claudeGoalMode).toBe('aggregate');
      expect(plan.claudeObjective ?? '').toMatch(/Complete all ultragoal stories/);
      expect(plan.claudeObjective ?? '').toMatch(/G001-build-the-cli/);
      expect(plan.goals[0]?.id).toBe('G001-build-the-cli');
      expect(plan.goals[0]?.status).toBe('pending');
      expect(plan.briefPath).toBe('.omc/ultragoal/brief.md');
      expect(plan.goalsPath).toBe('.omc/ultragoal/goals.json');
      expect(plan.ledgerPath).toBe('.omc/ultragoal/ledger.jsonl');
      expect(await readFile(join(cwd, '.omc/ultragoal/brief.md'), 'utf-8')).toBe('- Build the CLI\n- Add tests\n- Write docs\n');

      const ledger = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
      expect(ledger).toMatch(/"event":"plan_created"/);
    });
  });

  it('starts one story at a time and emits an aggregate Claude /goal handoff by default', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        goals: [
          { title: 'First', objective: 'Complete first milestone.' },
          { title: 'Second', objective: 'Complete second milestone.' },
        ],
      });

      const started = await startNextUltragoal(cwd, { now: new Date('2026-05-04T10:01:00Z') });
      expect(started.goal?.id).toBe('G001-first');
      expect(started.goal?.status).toBe('in_progress');
      expect(started.plan.activeGoalId).toBe('G001-first');

      const resumed = await startNextUltragoal(cwd, { now: new Date('2026-05-04T10:02:00Z') });
      expect(resumed.goal?.id).toBe('G001-first');
      expect(resumed.resumed).toBe(true);

      const instruction = buildClaudeGoalInstruction(started.goal!, started.plan);
      expect(instruction).toMatch(/first confirm the active Claude \/goal for this session/i);
      expect(instruction).toMatch(/invoke \/goal/i);
      expect(instruction).toMatch(/ask the user to type it/i);
      expect(instruction).toMatch(/does not satisfy the PreToolUse \/goal guard/i);
      expect(instruction).toMatch(/if `omc` is not on PATH.*oh-my-claudecode\.js/i);
      expect(instruction).toMatch(/Claude \/goal = the whole ultragoal run/i);
      expect(instruction).toMatch(/same aggregate objective as active/i);
      expect(instruction).toMatch(/do not clear the \/goal yet/i);
      expect(instruction).not.toMatch(/fresh Claude Code session/i);
      expect(instruction).toMatch(/--claude-goal-json/);
      expect(instruction).toMatch(/Complete all ultragoal stories/);
      expect(instruction).toMatch(/Complete first milestone/);
      expect(instruction).not.toMatch(/get_goal/);
      expect(instruction).not.toMatch(/create_goal/);
      expect(instruction).not.toMatch(/update_goal/);
      expect(instruction).not.toMatch(/\bcodex\b/i);
    });
  });

  // Content test, not a behaviour test: it pins the final-gate wording of the handoff text.
  it.each(['per_story', 'aggregate'] as const)('names the code-reviewer and architect agents in the %s final gate, not $code-review', async (claudeGoalMode) => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        claudeGoalMode,
        goals: [{ title: 'Only', objective: 'Complete the only milestone.' }],
      });

      const started = await startNextUltragoal(cwd);
      const instruction = buildClaudeGoalInstruction(started.goal!, started.plan);
      expect(instruction).toContain('code-reviewer agent');
      expect(instruction).toContain('architect agent');
      expect(instruction).not.toContain('$code-review');
    });
  });

  it('targets named goals, preserves attempts on resume, and rejects conflicting or ineligible ids', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        goals: [
          { title: 'First', objective: 'first' },
          { title: 'Second', objective: 'second' },
          { title: 'Third', objective: 'third' },
        ],
      });
      const named = await startNextUltragoal(cwd, { goalId: 'G003-third' });
      expect(named.goal?.id).toBe('G003-third');
      expect(named.goal?.attempt).toBe(1);
      const resumed = await startNextUltragoal(cwd, { goalId: 'G003-third' });
      expect(resumed.resumed).toBe(true);
      expect(resumed.goal?.attempt).toBe(1);
      await expect(startNextUltragoal(cwd, { goalId: 'G002-second' })).rejects.toThrow(/active goal G003-third/);
      const unchanged = await readUltragoalPlan(cwd);
      expect(unchanged.activeGoalId).toBe('G003-third');
      expect(unchanged.goals.find((goal) => goal.id === 'G002-second')?.status).toBe('pending');
    });
  });

  it('requires explicit retry for a named failed goal', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'First', objective: 'first' }] });
      const started = await startNextUltragoal(cwd);
      await checkpointUltragoal(cwd, { goalId: started.goal!.id, status: 'failed', evidence: 'failed' });
      await expect(startNextUltragoal(cwd, { goalId: started.goal!.id })).rejects.toThrow(/without --retry-failed/);
      const retried = await startNextUltragoal(cwd, { goalId: started.goal!.id, retryFailed: true });
      expect(retried.goal?.id).toBe(started.goal!.id);
      expect(retried.goal?.attempt).toBe(2);
    });
  });

  it('checkpoints success, advances, and supports failed-goal retry', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        goals: [
          { title: 'First', objective: 'Complete first milestone.' },
          { title: 'Second', objective: 'Complete second milestone.' },
        ],
      });

      const first = await startNextUltragoal(cwd);
      const aggregateObjective = first.plan.claudeObjective!;
      await expect(
        checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'complete',
          evidence: 'premature aggregate completion',
          claudeGoal: { goal: { objective: aggregateObjective, status: 'complete' } },
        }),
      ).rejects.toThrow(/expected active/);
      await checkpointUltragoal(cwd, {
        goalId: first.goal!.id,
        status: 'complete',
        evidence: 'unit tests passed',
        claudeGoal: { goal: { objective: aggregateObjective, status: 'active' } },
      });
      const second = await startNextUltragoal(cwd);
      expect(second.goal?.id).toBe('G002-second');

      await expect(
        checkpointUltragoal(cwd, {
          goalId: second.goal!.id,
          status: 'complete',
          evidence: 'not final yet',
          claudeGoal: { goal: { objective: aggregateObjective, status: 'active' } },
        }),
      ).rejects.toThrow(/--quality-gate-json/);

      await checkpointUltragoal(cwd, { goalId: second.goal!.id, status: 'failed', evidence: 'blocked' });
      const noPending = await startNextUltragoal(cwd);
      expect(noPending.goal).toBeNull();
      expect(noPending.done).toBe(false);

      const retry = await startNextUltragoal(cwd, { retryFailed: true });
      expect(retry.goal?.id).toBe('G002-second');
      expect(retry.goal?.status).toBe('in_progress');
      expect(retry.goal?.attempt).toBe(2);

      const plan = await readUltragoalPlan(cwd);
      expect(plan.goals[0]?.evidence).toBe('unit tests passed');
      const ledger = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
      expect(ledger).toMatch(/"event":"goal_completed"/);
      expect(ledger).toMatch(/"event":"goal_failed"/);
      expect(ledger).toMatch(/"event":"goal_retried"/);
    });
  });

  it('reconciles completed task-scoped Claude snapshot to finish exploded aggregate ultragoal bookkeeping', async () => {
    await withTempRepo(async (cwd) => {
      const taskObjective = 'Fix the mismatch between Claude immutable completed /goal snapshots and OMC ultragoal checkpoint reconciliation.';
      await createUltragoalPlan(cwd, {
        brief: taskObjective,
        goals: Array.from({ length: 136 }, (_, index) => ({
          title: `Micro goal ${index + 1}`,
          objective: `Synthetic bookkeeping slice ${index + 1}.`,
        })),
      });

      const first = await startNextUltragoal(cwd);
      expect(first.goal?.id).toBe('G001-micro-goal-1');

      const reconciled = await checkpointUltragoal(cwd, {
        goalId: first.goal!.id,
        status: 'complete',
        evidence: 'Actual planned work done for .omc/ultragoal/goals.json G001-micro-goal-1; validation complete; reviews clean.',
        claudeGoal: { goal: { objective: taskObjective, status: 'complete' } },
        qualityGate: cleanQualityGate(),
        now: new Date('2026-05-04T10:04:00Z'),
      });

      expect(reconciled.goals.length).toBe(136);
      expect(reconciled.goals.filter((goal) => goal.status === 'complete').length).toBe(0);
      expect(reconciled.goals[0]?.status).toBe('in_progress');
      expect(reconciled.activeGoalId).toBeUndefined();
      expect(reconciled.aggregateCompletion?.status).toBe('complete');
      expect(reconciled.aggregateCompletion?.evidence ?? '').toMatch(/planned work done/);
      expect(isUltragoalDone(reconciled)).toBe(true);

      const next = await startNextUltragoal(cwd);
      expect(next.goal).toBeNull();
      expect(next.done).toBe(true);

      const ledger = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
      expect(ledger).toMatch(/microgoal ledger progress remains independent/);
      expect((ledger.match(/"event":"aggregate_completed"/g) ?? []).length).toBe(1);
      expect((ledger.match(/"event":"goal_completed"/g) ?? []).length).toBe(0);
    });
  });

  it('fails closed for task-scoped aggregate completion without plan mapping or evidence', async () => {
    await withTempRepo(async (cwd) => {
      const taskObjective = 'Implement the reconciler fix described in the approved ultragoal brief.';
      await createUltragoalPlan(cwd, {
        brief: taskObjective,
        goals: [
          { title: 'First', objective: 'Synthetic slice 1.' },
          { title: 'Second', objective: 'Synthetic slice 2.' },
        ],
      });

      const first = await startNextUltragoal(cwd);
      await expect(
        checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'complete',
          evidence: 'Actual planned work done for .omc/ultragoal/goals.json G001-first; validation complete; reviews clean.',
          claudeGoal: { goal: { objective: 'Unrelated completed task', status: 'complete' } },
          qualityGate: cleanQualityGate(),
        }),
      ).rejects.toThrow(/objective mismatch/);

      await expect(
        checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'complete',
          evidence: 'done',
          claudeGoal: { goal: { objective: taskObjective, status: 'complete' } },
          qualityGate: cleanQualityGate(),
        }),
      ).rejects.toThrow(/Completed task-scoped aggregate reconciliation requires .*active in-progress/);

      await expect(
        checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'complete',
          evidence: 'Actual planned work done for .omc/ultragoal/goals.json G001-first; validation complete; reviews clean.',
          claudeGoal: { goal: { objective: taskObjective, status: 'complete' } },
        }),
      ).rejects.toThrow(/quality-gate-json|quality gate/i);
    });
  });

  it('fails closed for task-scoped aggregate completion on a non-active microgoal id', async () => {
    await withTempRepo(async (cwd) => {
      const taskObjective = 'Fix the mismatch between Claude immutable completed /goal snapshots and OMC ultragoal checkpoint reconciliation.';
      await createUltragoalPlan(cwd, {
        brief: taskObjective,
        goals: [
          { title: 'First', objective: 'Synthetic slice 1.' },
          { title: 'Second', objective: 'Synthetic slice 2.' },
        ],
      });

      const first = await startNextUltragoal(cwd);
      const aggregateObjective = first.plan.claudeObjective!;
      expect(first.goal?.id).toBe('G001-first');
      expect(first.plan.activeGoalId).toBe('G001-first');

      await expect(
        checkpointUltragoal(cwd, {
          goalId: 'G002-second',
          status: 'complete',
          evidence: 'second audit passed out of order',
          claudeGoal: { goal: { objective: aggregateObjective, status: 'active' } },
        }),
      ).rejects.toThrow(/Cannot record a complete checkpoint for G002-second while it is pending/);

      await expect(
        checkpointUltragoal(cwd, { goalId: 'G002-second', status: 'failed', evidence: 'failed out of order' }),
      ).rejects.toThrow(/Cannot record a failed checkpoint for G002-second while it is pending/);

      await expect(
        checkpointUltragoal(cwd, {
          goalId: 'G002-second',
          status: 'complete',
          evidence: 'Actual planned work done for .omc/ultragoal/goals.json G002-second; validation complete; reviews clean.',
          claudeGoal: { goal: { objective: taskObjective, status: 'complete' } },
          qualityGate: cleanQualityGate(),
        }),
      ).rejects.toThrow(/Cannot record a complete checkpoint for G002-second while it is pending/);

      const plan = await readUltragoalPlan(cwd);
      expect(plan.activeGoalId).toBe('G001-first');
      expect(plan.aggregateCompletion).toBeUndefined();
      expect(plan.goals.find((goal) => goal.id === 'G001-first')?.status).toBe('in_progress');
      expect(plan.goals.find((goal) => goal.id === 'G002-second')?.status).toBe('pending');

      const ledger = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
      expect((ledger.match(/"event":"aggregate_completed"/g) ?? []).length).toBe(0);
    });
  });

  it('requires aggregate Claude /goal completion only for the final story', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        goals: [
          { title: 'First', objective: 'Complete first milestone.' },
          { title: 'Second', objective: 'Complete second milestone.' },
        ],
      });

      const first = await startNextUltragoal(cwd);
      const aggregateObjective = first.plan.claudeObjective!;
      await checkpointUltragoal(cwd, {
        goalId: first.goal!.id,
        status: 'complete',
        evidence: 'first audit passed',
        claudeGoal: { goal: { objective: aggregateObjective, status: 'active' } },
      });

      const second = await startNextUltragoal(cwd);
      await checkpointUltragoal(cwd, {
        goalId: second.goal!.id,
        status: 'complete',
        evidence: 'final audit passed',
        claudeGoal: { goal: { objective: aggregateObjective, status: 'complete' } },
        qualityGate: cleanQualityGate(),
      });

      const plan = await readUltragoalPlan(cwd);
      expect(plan.goals.every((goal) => goal.status === 'complete')).toBe(true);
      expect(plan.activeGoalId).toBeUndefined();
    });
  });

  it('treats existing v1 plans without mode metadata as legacy per-story plans', async () => {
    await withTempRepo(async (cwd) => {
      const created = await createUltragoalPlan(cwd, {
        brief: 'brief',
        claudeGoalMode: 'per_story',
        goals: [
          { title: 'First', objective: 'Complete first milestone.' },
        ],
      });
      delete created.claudeGoalMode;
      delete created.claudeObjective;
      await writeFile(join(cwd, '.omc/ultragoal/goals.json'), `${JSON.stringify(created, null, 2)}\n`);

      const first = await startNextUltragoal(cwd);
      const instruction = buildClaudeGoalInstruction(first.goal!, first.plan);
      expect(instruction).toMatch(/Ultragoal active-goal handoff/);
      expect(instruction).toMatch(/fresh Claude Code session/);
      expect(instruction).toMatch(/ask the user to type it/i);
      expect(instruction).toMatch(/does not satisfy the PreToolUse \/goal guard/i);

      await checkpointUltragoal(cwd, {
        goalId: first.goal!.id,
        status: 'complete',
        evidence: 'legacy per-story audit passed',
        claudeGoal: { goal: { objective: first.goal!.objective, status: 'complete' } },
        qualityGate: cleanQualityGate(),
      });

      const plan = await readUltragoalPlan(cwd);
      expect(plan.goals[0]?.status).toBe('complete');
    });
  });

  it('appends goals without changing the stored aggregate objective', async () => {
    await withTempRepo(async (cwd) => {
      const plan = await createUltragoalPlan(cwd, {
        brief: 'brief',
        goals: [{ title: 'First', objective: 'Complete first milestone.' }],
      });
      const objective = plan.claudeObjective;
      const added = await addUltragoalGoal(cwd, {
        title: 'Resolve final code-review blockers',
        objective: 'Fix review blockers and rerun final gates.',
        evidence: 'review findings',
      });

      expect(added.goal.id).toBe('G002-resolve-final-code-review-blockers');
      expect(added.goal.status).toBe('pending');
      expect(added.plan.claudeObjective).toBe(objective);

      const ledger = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
      expect(ledger).toMatch(/"event":"goal_added"/);
    });
  });

  it('records final aggregate review blockers atomically and starts the blocker next', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        goals: [{ title: 'Final', objective: 'Complete final milestone.' }],
      });
      const started = await startNextUltragoal(cwd);
      const objective = started.plan.claudeObjective!;

      const result = await recordFinalReviewBlockers(cwd, {
        goalId: started.goal!.id,
        title: 'Resolve final code-review blockers',
        objective: 'Fix final code-review blockers and rerun final gates.',
        evidence: 'code-review REQUEST CHANGES',
        claudeGoal: { goal: { objective, status: 'active' } },
      });

      expect(result.blockedGoal.status).toBe('review_blocked');
      expect(result.addedGoal.status).toBe('pending');
      expect(result.plan.activeGoalId).toBeUndefined();
      expect(result.plan.claudeObjective).toBe(objective);

      const next = await startNextUltragoal(cwd);
      expect(next.goal?.id).toBe(result.addedGoal.id);

      const ledger = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
      expect(ledger).toMatch(/"event":"final_review_failed"/);
      expect(ledger).toMatch(/"event":"goal_review_blocked"/);
    });
  });

  it('records final per-story review blockers without claiming Claude /goal completion', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        claudeGoalMode: 'per_story',
        goals: [{ title: 'Final', objective: 'Complete final milestone.' }],
      });
      const started = await startNextUltragoal(cwd);
      const result = await recordFinalReviewBlockers(cwd, {
        goalId: started.goal!.id,
        title: 'Resolve final code-review blockers',
        objective: 'Fix final code-review blockers in a fresh goal context.',
        evidence: 'architect BLOCK',
        claudeGoal: { goal: { objective: started.goal!.objective, status: 'active' } },
      });

      expect(result.blockedGoal.status).toBe('review_blocked');
      expect(result.addedGoal.status).toBe('pending');
      expect(isUltragoalDone(result.plan)).toBe(false);
    });
  });

  it('requires structured final quality gate evidence for clean completion', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        goals: [{ title: 'Final', objective: 'Complete final milestone.' }],
      });
      const started = await startNextUltragoal(cwd);
      const objective = started.plan.claudeObjective!;

      await expect(
        checkpointUltragoal(cwd, {
          goalId: started.goal!.id,
          status: 'complete',
          evidence: 'tests passed',
          claudeGoal: { goal: { objective, status: 'complete' } },
        }),
      ).rejects.toThrow(/quality-gate-json|quality gate/i);

      await expect(
        checkpointUltragoal(cwd, {
          goalId: started.goal!.id,
          status: 'complete',
          evidence: 'tests passed',
          claudeGoal: { goal: { objective, status: 'complete' } },
          qualityGate: {
            ...cleanQualityGate(),
            codeReview: { recommendation: 'COMMENT', architectStatus: 'CLEAR', evidence: 'not clean' },
          },
        }),
      ).rejects.toThrow(/APPROVE/);

      await expect(
        checkpointUltragoal(cwd, {
          goalId: started.goal!.id,
          status: 'complete',
          evidence: 'tests passed',
          claudeGoal: { goal: { objective, status: 'complete' } },
          qualityGate: {
            ...cleanQualityGate(),
            aiSlopCleaner: { status: 'not_applicable', evidence: 'skipped cleaner' },
          },
        }),
      ).rejects.toThrow(/aiSlopCleaner\.status="passed"/);

      await checkpointUltragoal(cwd, {
        goalId: started.goal!.id,
        status: 'complete',
        evidence: 'final gates passed',
        claudeGoal: { goal: { objective, status: 'complete' } },
        qualityGate: cleanQualityGate(),
      });
      const plan = await readUltragoalPlan(cwd);
      expect(isUltragoalDone(plan)).toBe(true);
      const ledger = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
      expect(ledger).toMatch(/"qualityGate"/);
      expect(ledger).toMatch(/"aiSlopCleaner"/);
      expect(ledger).toMatch(/"codeReview"/);
    });
  });

  it('records a completed legacy Claude-goal blocker without failing the active ultragoal', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        claudeGoalMode: 'per_story',
        goals: [
          { title: 'First', objective: 'Complete first milestone.' },
        ],
      });

      const first = await startNextUltragoal(cwd);
      const blocked = await checkpointUltragoal(cwd, {
        goalId: first.goal!.id,
        status: 'blocked',
        evidence: 'completed aggregate Claude /goal blocks new /goal',
        claudeGoal: { goal: { objective: 'achieve all goals on this repo ultragoal status', status: 'complete' } },
        now: new Date('2026-05-04T10:03:00Z'),
      });

      expect(blocked.activeGoalId).toBe(first.goal!.id);
      expect(blocked.goals[0]?.status).toBe('in_progress');
      expect(blocked.goals[0]?.failureReason).toBeUndefined();
      expect(blocked.goals[0]?.failedAt).toBeUndefined();

      const ledger = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
      expect(ledger).toMatch(/"event":"goal_blocked"/);
      expect(ledger).toMatch(/completed aggregate Claude \/goal blocks new \/goal/);
    });
  });

  it('guides different completed legacy snapshots to blocked checkpoints and fresh sessions', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        claudeGoalMode: 'per_story',
        goals: [
          { title: 'First', objective: 'Complete first milestone.' },
        ],
      });

      const first = await startNextUltragoal(cwd);
      await expect(
        checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'complete',
          evidence: 'audit passed but wrong Claude /goal snapshot',
          claudeGoal: { goal: { objective: 'Completed legacy objective', status: 'complete' } },
        }),
      ).rejects.toThrow(/objective mismatch[\s\S]*--status blocked[\s\S]*fresh Claude Code session/);
    });
  });

  it('rejects blocked checkpoints for active or same-objective Claude goals', async () => {
    await withTempRepo(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        claudeGoalMode: 'per_story',
        goals: [
          { title: 'First', objective: 'Complete first milestone.' },
        ],
      });

      const first = await startNextUltragoal(cwd);
      await expect(
        checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'blocked',
          evidence: 'active wrong goal',
          claudeGoal: { goal: { objective: 'Different active work', status: 'active' } },
        }),
      ).rejects.toThrow(/strict objective mismatch protection remains required/);

      await expect(
        checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'blocked',
          evidence: 'same complete goal',
          claudeGoal: { goal: { objective: first.goal!.objective, status: 'complete' } },
        }),
      ).rejects.toThrow(/different completed legacy Claude goal/);
    });
  });

  describe('plan-id support (multi-plan parallelism)', () => {
    it('writes legacy paths when neither planId nor autoPlanId is set', async () => {
      await withTempRepo(async (cwd) => {
        const plan = await createUltragoalPlan(cwd, { brief: '- thing' });
        expect(plan.planId).toBeUndefined();
        expect(plan.goalsPath).toBe('.omc/ultragoal/goals.json');
      });
    });

    it('writes under plans/{planId}/ when --plan-id is explicit', async () => {
      await withTempRepo(async (cwd) => {
        const plan = await createUltragoalPlan(cwd, { brief: '- thing', planId: 'feature-a' });
        expect(plan.planId).toBe('feature-a');
        expect(plan.goalsPath).toBe('.omc/ultragoal/plans/feature-a/goals.json');
        expect(plan.briefPath).toBe('.omc/ultragoal/plans/feature-a/brief.md');
        expect(plan.ledgerPath).toBe('.omc/ultragoal/plans/feature-a/ledger.jsonl');
        expect(await readFile(join(cwd, '.omc/ultragoal/plans/feature-a/goals.json'), 'utf-8')).toMatch(/"planId": "feature-a"/);
      });
    });

    it('autoPlanId generates {ts}-{slug} and stamps the plan', async () => {
      await withTempRepo(async (cwd) => {
        const plan = await createUltragoalPlan(cwd, { brief: 'Migrate the auth subsystem to OAuth', autoPlanId: true, now: new Date(1716393600000) });
        expect(plan.planId).toMatch(/^1716393600000-migrate-the-auth-subsystem-to-oauth$/);
        expect(plan.goalsPath).toContain('plans/1716393600000-migrate-the-auth-subsystem-to-oauth/goals.json');
      });
    });

    it('rejects both --plan-id and --auto-plan-id', async () => {
      await withTempRepo(async (cwd) => {
        await expect(
          createUltragoalPlan(cwd, { brief: 'x', planId: 'a', autoPlanId: true }),
        ).rejects.toThrow(/either --plan-id or --auto-plan-id/);
      });
    });

    it('two parallel plans share .omc/ultragoal/ without colliding', async () => {
      await withTempRepo(async (cwd) => {
        const a = await createUltragoalPlan(cwd, { brief: '- A1\n- A2', planId: 'session-a' });
        const b = await createUltragoalPlan(cwd, { brief: '- B1\n- B2', planId: 'session-b' });
        expect(a.goalsPath).toBe('.omc/ultragoal/plans/session-a/goals.json');
        expect(b.goalsPath).toBe('.omc/ultragoal/plans/session-b/goals.json');
        const readA = await readUltragoalPlan(cwd, 'session-a');
        const readB = await readUltragoalPlan(cwd, 'session-b');
        expect(readA.goals.length).toBe(2);
        expect(readB.goals.length).toBe(2);
        expect(readA.goals[0]!.id).toBe('G001-a1');
        expect(readB.goals[0]!.id).toBe('G001-b1');
      });
    });

    it('checkpoints route to the correct plan ledger', async () => {
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, { brief: '- Just one story', planId: 'p1' });
        const start = await startNextUltragoal(cwd, { planId: 'p1' });
        const aggregateObjective = start.plan.claudeObjective!;
        await checkpointUltragoal(cwd, {
          planId: 'p1',
          goalId: start.goal!.id,
          status: 'complete',
          evidence: 'planned work done; tests passed clean; review APPROVED CLEAR',
          claudeGoal: { goal: { objective: aggregateObjective, status: 'complete' } },
          qualityGate: cleanQualityGate(),
        });
        const ledger = await readFile(join(cwd, '.omc/ultragoal/plans/p1/ledger.jsonl'), 'utf-8');
        expect(ledger).toMatch(/"event":"plan_created"/);
        expect(ledger).toMatch(/"event":"goal_started"/);
        expect(ledger).toMatch(/"event":(?:"aggregate_completed"|"goal_completed")/);
      });
    });

    it('rejects invalid plan-id with bad chars', async () => {
      await withTempRepo(async (cwd) => {
        await expect(
          createUltragoalPlan(cwd, { brief: 'x', planId: '../escape' }),
        ).rejects.toThrow(/Invalid plan id/);
      });
    });
  });

  describe('status-output proof for the aggregate /goal condition', () => {
    async function withMaxTurns<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
      const original = process.env.OMC_ULTRAGOAL_GOAL_MAX_TURNS;
      if (value === undefined) delete process.env.OMC_ULTRAGOAL_GOAL_MAX_TURNS;
      else process.env.OMC_ULTRAGOAL_GOAL_MAX_TURNS = value;
      try {
        return await run();
      } finally {
        if (original === undefined) delete process.env.OMC_ULTRAGOAL_GOAL_MAX_TURNS;
        else process.env.OMC_ULTRAGOAL_GOAL_MAX_TURNS = original;
      }
    }

    const twoGoals = [
      { title: 'First', objective: 'Complete first milestone.' },
      { title: 'Second', objective: 'Complete second milestone.' },
    ];

    it('ends the aggregate condition with a status-output proof and marks the plan', async () => {
      await withTempRepo(async (cwd) => {
        const plan = await createUltragoalPlan(cwd, { brief: 'brief', goals: twoGoals });

        expect(plan.claudeObjectiveProof).toBe('status-output');
        const proofSentence = `. Done when \`omc ultragoal status\` shown in this conversation prints the line \`${ULTRAGOAL_DONE_LINE}\`.`;
        expect(plan.claudeObjective?.endsWith(proofSentence)).toBe(true);
        expect(plan.claudeObjective).not.toMatch(/stop after/);
      });
    });

    it('adds the turn clause and the re-/goal sentence when OMC_ULTRAGOAL_GOAL_MAX_TURNS is positive', async () => {
      await withTempRepo(async (cwd) => {
        await withMaxTurns('200', async () => {
          const plan = await createUltragoalPlan(cwd, { brief: 'brief', goals: twoGoals });
          expect(plan.claudeObjective).toMatch(/, or stop after 200 turns\.$/);

          const started = await startNextUltragoal(cwd);
          const instruction = buildClaudeGoalInstruction(started.goal!, started.plan);
          expect(instruction).toContain('ask the user to set /goal again with the same condition');
        });
      });
    });

    it('omits the turn clause and the re-/goal sentence when the variable is unset', async () => {
      await withTempRepo(async (cwd) => {
        await withMaxTurns(undefined, async () => {
          const plan = await createUltragoalPlan(cwd, { brief: 'brief', goals: twoGoals });
          expect(plan.claudeObjective).not.toMatch(/stop after/);

          const started = await startNextUltragoal(cwd);
          const instruction = buildClaudeGoalInstruction(started.goal!, started.plan);
          expect(instruction).not.toContain('ask the user to set /goal again with the same condition');
        });
      });
    });

    it('keeps the legacy condition and instruction for a plan without a stored objective', async () => {
      await withTempRepo(async (cwd) => {
        const plan = await createUltragoalPlan(cwd, { brief: 'brief', goals: twoGoals });
        const legacy = { ...plan };
        delete legacy.claudeObjective;
        delete legacy.claudeObjectiveProof;

        const instruction = buildClaudeGoalInstruction(legacy.goals[0]!, legacy);
        expect(instruction).toContain('Complete all ultragoal stories in .omc/ultragoal/goals.json: G001-first First; G002-second Second');
        expect(instruction).not.toContain('stop after');
        expect(instruction).not.toContain(ULTRAGOAL_DONE_LINE);
      });
    });

    it('uses the fallback condition and keeps the proof clause within 4000 characters near the limit', async () => {
      await withTempRepo(async (cwd) => {
        // Full aggregate text is 3950 characters: it fits alone but not with the 119-character proof clause.
        const title = 'x'.repeat(3847);
        const plan = await createUltragoalPlan(cwd, {
          brief: 'brief',
          goals: [{ title, objective: 'Complete the milestone.' }],
        });

        expect(plan.claudeObjective).toMatch(/^Complete all ultragoal stories listed in \.omc\/ultragoal\/goals\.json\. /);
        expect(plan.claudeObjective).toContain(ULTRAGOAL_DONE_LINE);
        expect(plan.claudeObjective!.length).toBeLessThanOrEqual(4000);
      });
    });

    it('accepts the final checkpoint with an active snapshot and a passing quality gate', async () => {
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, { brief: 'brief', goals: twoGoals });
        const first = await startNextUltragoal(cwd);
        await checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'complete',
          evidence: 'first milestone done',
          claudeGoal: { goal: { objective: first.plan.claudeObjective, status: 'active' } },
        });
        const second = await startNextUltragoal(cwd);
        const objective = second.plan.claudeObjective;

        await expect(
          checkpointUltragoal(cwd, {
            goalId: second.goal!.id,
            status: 'complete',
            evidence: 'final milestone done',
            claudeGoal: { goal: { objective, status: 'active' } },
          }),
        ).rejects.toThrow(/--quality-gate-json/);

        const plan = await checkpointUltragoal(cwd, {
          goalId: second.goal!.id,
          status: 'complete',
          evidence: 'final milestone done',
          claudeGoal: { goal: { objective, status: 'active' } },
          qualityGate: cleanQualityGate(),
        });
        expect(plan.goals[1]?.status).toBe('complete');
        expect(isUltragoalDone(plan)).toBe(true);
      });
    });

    it('still requires a complete snapshot at the final checkpoint for a plan without the proof field', async () => {
      await withTempRepo(async (cwd) => {
        const plan = await createUltragoalPlan(cwd, { brief: 'brief', goals: twoGoals });
        const created = JSON.parse(await readFile(join(cwd, '.omc/ultragoal/goals.json'), 'utf-8')) as Record<string, unknown>;
        delete created.claudeObjective;
        delete created.claudeObjectiveProof;
        await writeFile(join(cwd, '.omc/ultragoal/goals.json'), `${JSON.stringify(created, null, 2)}\n`);
        const legacyObjective = 'Complete all ultragoal stories in .omc/ultragoal/goals.json: G001-first First; G002-second Second';
        expect(plan.claudeObjectiveProof).toBe('status-output');

        const first = await startNextUltragoal(cwd);
        await checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'complete',
          evidence: 'first milestone done',
          claudeGoal: { goal: { objective: legacyObjective, status: 'active' } },
        });
        const second = await startNextUltragoal(cwd);
        await expect(
          checkpointUltragoal(cwd, {
            goalId: second.goal!.id,
            status: 'complete',
            evidence: 'final milestone done',
            claudeGoal: { goal: { objective: legacyObjective, status: 'active' } },
            qualityGate: cleanQualityGate(),
          }),
        ).rejects.toThrow(/not complete/);
      });
    });
  });

  describe('final review blocker ceiling', () => {
    const CEILING_ENV = 'OMC_ULTRAGOAL_MAX_REVIEW_BLOCKERS';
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

    // Starts the newest pending story and records one final-review round against it.
    async function recordRound(cwd: string) {
      const started = await startNextUltragoal(cwd);
      return recordFinalReviewBlockers(cwd, {
        goalId: started.goal!.id,
        title: 'Resolve final code-review blockers',
        objective: 'Fix final code-review blockers and rerun final gates.',
        evidence: 'code-review REQUEST CHANGES',
        claudeGoal: { goal: { objective: started.plan.claudeObjective!, status: 'active' } },
      });
    }

    it('has no review blocker ceiling when the variable is unset', async () => {
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'Final', objective: 'Complete final milestone.' }] });
        for (let round = 0; round < 5; round += 1) await recordRound(cwd);

        const plan = await readUltragoalPlan(cwd);
        expect(plan.goals.filter((goal) => goal.status === 'review_blocked')).toHaveLength(5);
      });
    });

    it('accepts exactly the configured number of rounds and refuses one more', async () => {
      process.env[CEILING_ENV] = '2';
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'Final', objective: 'Complete final milestone.' }] });
        for (let round = 0; round < 2; round += 1) await recordRound(cwd);

        await expect(recordRound(cwd)).rejects.toThrow(/OMC_ULTRAGOAL_MAX_REVIEW_BLOCKERS/);
      });
    });

    it('has no ceiling when the variable is 0', async () => {
      process.env[CEILING_ENV] = '0';
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'Final', objective: 'Complete final milestone.' }] });
        for (let round = 0; round < 5; round += 1) await recordRound(cwd);

        const plan = await readUltragoalPlan(cwd);
        expect(plan.goals.filter((goal) => goal.status === 'review_blocked')).toHaveLength(5);
      });
    });

    it('has no ceiling for an empty variable and warns nothing', async () => {
      process.env[CEILING_ENV] = '';
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'Final', objective: 'Complete final milestone.' }] });
        for (let round = 0; round < 5; round += 1) await recordRound(cwd);

        expect((await readUltragoalPlan(cwd)).goals.filter((goal) => goal.status === 'review_blocked')).toHaveLength(5);
      });
      expect(warn).not.toHaveBeenCalled();
    });

    it.each(['-1', '-3', '3.5', '0x3', '1e1', 'Infinity', 'abc'])('falls back to no ceiling when the variable is %j', async (value) => {
      process.env[CEILING_ENV] = value;
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'Final', objective: 'Complete final milestone.' }] });
        for (let round = 0; round < 5; round += 1) await recordRound(cwd);

        expect((await readUltragoalPlan(cwd)).goals.filter((goal) => goal.status === 'review_blocked')).toHaveLength(5);
      });
    });

    it.each(['-1', '3.5', 'abc'])('prints one warning line and no other output for the invalid variable %j', async (value) => {
      process.env[CEILING_ENV] = value;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'Final', objective: 'Complete final milestone.' }] });
        await recordRound(cwd);
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(CEILING_ENV);
      expect(String(warn.mock.calls[0]?.[0])).toContain(value);
    });

    it('keeps the refused round in the ledger as a capped final_review_failed row and names the checkpoint that ends the goal', async () => {
      process.env[CEILING_ENV] = '3';
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, { brief: 'brief', goals: [{ title: 'Final', objective: 'Complete final milestone.' }] });
        for (let round = 0; round < 3; round += 1) await recordRound(cwd);
        const started = await startNextUltragoal(cwd);
        const goalId = started.goal!.id;
        const evidence = 'fourth review: two blockers remain';

        await expect(recordFinalReviewBlockers(cwd, {
          goalId,
          title: 'Resolve final code-review blockers',
          objective: 'Fix final code-review blockers and rerun final gates.',
          evidence,
          claudeGoal: { goal: { objective: started.plan.claudeObjective!, status: 'active' } },
        })).rejects.toThrow(`omc ultragoal checkpoint --goal-id ${goalId} --status failed --evidence`);

        const rows = (await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
        const capped = rows.filter((row) => row.event === 'final_review_failed' && row.capped === true);
        expect(capped).toHaveLength(1);
        expect(capped[0]).toMatchObject({ goalId, status: 'in_progress', evidence });

        const plan = await readUltragoalPlan(cwd);
        expect(plan.goals.find((goal) => goal.id === goalId)?.status).toBe('in_progress');
        expect(plan.activeGoalId).toBe(goalId);
        expect(plan.goals).toHaveLength(4);
      });
    });
  });

  describe('multi-repo workspace anchor', () => {
    it('writes artifacts to the workspace anchor .omc/ when .omc-workspace marker exists in a parent dir', async () => {
      const workspaceRoot = await mkdtemp(join(homedir(), 'omc-workspace-anchor-'));
      try {
        // Create workspace marker so getOmcRoot() anchors to workspaceRoot
        writeFileSync(join(workspaceRoot, '.omc-workspace'), '{}');

        // Create a sub-git-repo inside the workspace
        const subDir = join(workspaceRoot, 'sub');
        mkdirSync(subDir, { recursive: true });
        execSync('git init', { cwd: subDir, stdio: 'pipe' });

        // Clear the LRU caches so our new directories are picked up
        clearWorktreeCache();

        await createUltragoalPlan(subDir, { brief: 'test', planId: 'p1' });

        // Artifacts must land in the workspace anchor, not in the sub-git-repo
        expect(existsSync(join(workspaceRoot, '.omc', 'ultragoal', 'plans', 'p1', 'goals.json'))).toBe(true);
        expect(existsSync(join(subDir, '.omc', 'ultragoal'))).toBe(false);
      } finally {
        clearWorktreeCache();
        await rm(workspaceRoot, { recursive: true, force: true });
      }
    });
  });

  describe('review-round fixes', () => {
    const TASK_OBJECTIVE = 'Fix the mismatch between Claude immutable completed /goal snapshots and OMC ultragoal checkpoint reconciliation.';
    const REFUSE_APPEND_ENV = 'OMC_ULTRAGOAL_REFUSE_APPEND_AFTER_AGGREGATE';
    let savedRefuseAppend: string | undefined;

    beforeEach(() => {
      savedRefuseAppend = process.env[REFUSE_APPEND_ENV];
      delete process.env[REFUSE_APPEND_ENV];
    });

    afterEach(() => {
      if (savedRefuseAppend === undefined) delete process.env[REFUSE_APPEND_ENV];
      else process.env[REFUSE_APPEND_ENV] = savedRefuseAppend;
    });

    it('refuses an allowActiveFinalClaudeGoal final story without a quality gate', async () => {
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, {
          brief: 'b',
          claudeGoalMode: 'per_story',
          goals: [{ title: 'Only', objective: 'Do work' }],
        });
        const started = await startNextUltragoal(cwd);
        await expect(checkpointUltragoal(cwd, {
          goalId: started.goal!.id,
          status: 'complete',
          evidence: 'done',
          claudeGoal: { goal: { objective: 'Do work', status: 'complete' } },
          allowActiveFinalClaudeGoal: true,
        })).rejects.toThrow(/Final ultragoal completion requires --quality-gate-json/);
      });
    });

    it('ultragoalDir refuses a plan id that leaves the plans directory', async () => {
      await withTempRepo(async (cwd) => {
        expect(() => ultragoalDir(cwd, '../../../escape')).toThrow(/Invalid plan id/);
      });
    });

    it('addUltragoalGoal refuses a traversal plan id and writes nothing outside the plans directory', async () => {
      await withTempRepo(async (cwd) => {
        const outsideGoals = join(cwd, 'escape', 'goals.json');
        mkdirSync(join(cwd, 'escape'), { recursive: true });
        writeFileSync(outsideGoals, JSON.stringify({ version: 1, goals: [] }));
        await expect(addUltragoalGoal(cwd, {
          planId: '../../../escape',
          title: 'Injected',
          objective: 'Do injected work',
        })).rejects.toThrow(/Invalid plan id/);
        expect(await readFile(outsideGoals, 'utf-8')).toBe(JSON.stringify({ version: 1, goals: [] }));
        expect(existsSync(join(cwd, 'escape', 'ledger.jsonl'))).toBe(false);
      });
    });

    it('a tampered planId inside goals.json cannot redirect writes out of the plan it was read from', async () => {
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, { brief: '- thing', planId: 'legit' });
        const goalsFile = join(cwd, '.omc/ultragoal/plans/legit/goals.json');
        const tampered = JSON.parse(await readFile(goalsFile, 'utf-8'));
        tampered.planId = '../../../escape';
        await writeFile(goalsFile, JSON.stringify(tampered, null, 2));

        const result = await addUltragoalGoal(cwd, { planId: 'legit', title: 'Second', objective: 'Do second work' });

        expect(result.plan.planId).toBe('legit');
        expect(existsSync(join(cwd, 'escape'))).toBe(false);
        expect(existsSync(join(cwd, '.omc/ultragoal/plans/legit/ledger.jsonl'))).toBe(true);
      });
    });

    it('a planId stored in a root goals.json cannot redirect writes out of the root plan', async () => {
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, { brief: '- thing' });
        const rootGoals = join(cwd, '.omc/ultragoal/goals.json');
        const tampered = JSON.parse(await readFile(rootGoals, 'utf-8'));
        tampered.planId = 'other';
        await writeFile(rootGoals, JSON.stringify(tampered, null, 2));

        await addUltragoalGoal(cwd, { title: 'Second', objective: 'Do second work' });

        const rootAfter = JSON.parse(await readFile(rootGoals, 'utf-8'));
        expect(rootAfter.goals.map((goal: { title: string }) => goal.title)).toContain('Second');
        expect(existsSync(join(cwd, '.omc/ultragoal/plans/other'))).toBe(false);
      });
    });

    it('addUltragoalGoal refuses a new goal on a plan already completed by aggregate reconciliation', async () => {
      process.env[REFUSE_APPEND_ENV] = '1';
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, {
          brief: TASK_OBJECTIVE,
          goals: [
            { title: 'Micro goal 1', objective: 'Synthetic bookkeeping slice 1.' },
            { title: 'Micro goal 2', objective: 'Synthetic bookkeeping slice 2.' },
          ],
        });
        const first = await startNextUltragoal(cwd);
        const reconciled = await checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'complete',
          evidence: 'Actual planned work done for .omc/ultragoal/goals.json G001-micro-goal-1; validation complete; reviews clean.',
          claudeGoal: { goal: { objective: TASK_OBJECTIVE, status: 'complete' } },
          qualityGate: cleanQualityGate(),
        });
        expect(reconciled.aggregateCompletion?.status).toBe('complete');

        await expect(addUltragoalGoal(cwd, { title: 'Follow-up', objective: 'Fix regression' })).rejects.toThrow(/already complete/);
        const plan = await readUltragoalPlan(cwd);
        expect(plan.goals.length).toBe(2);
        expect(isUltragoalDone(plan)).toBe(true);
      });
    });

    it('recordFinalReviewBlockers refuses a blocker story on a plan already completed by aggregate reconciliation', async () => {
      process.env[REFUSE_APPEND_ENV] = '1';
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, {
          brief: TASK_OBJECTIVE,
          goals: [{ title: 'Micro goal 1', objective: 'Synthetic bookkeeping slice 1.' }],
        });
        const first = await startNextUltragoal(cwd);
        const reconciled = await checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'complete',
          evidence: 'Actual planned work done for .omc/ultragoal/goals.json G001-micro-goal-1; validation complete; reviews clean.',
          claudeGoal: { goal: { objective: TASK_OBJECTIVE, status: 'complete' } },
          qualityGate: cleanQualityGate(),
        });
        expect(reconciled.aggregateCompletion?.status).toBe('complete');
        const ledgerBefore = await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8');
        const goalsBefore = JSON.stringify((await readUltragoalPlan(cwd)).goals);

        await expect(recordFinalReviewBlockers(cwd, {
          goalId: first.goal!.id,
          title: 'Resolve final code-review blockers',
          objective: 'Fix final code-review blockers and rerun final gates.',
          evidence: 'code-review REQUEST CHANGES',
          claudeGoal: { goal: { objective: first.plan.claudeObjective!, status: 'active' } },
        })).rejects.toThrow(/already complete/);
        const plan = await readUltragoalPlan(cwd);
        expect(plan.goals.length).toBe(1);
        expect(JSON.stringify(plan.goals)).toBe(goalsBefore);
        expect(await readFile(join(cwd, '.omc/ultragoal/ledger.jsonl'), 'utf-8')).toBe(ledgerBefore);
      });
    });

    it('addUltragoalGoal appends to a plan completed by aggregate reconciliation when the refusal is not enabled', async () => {
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, {
          brief: TASK_OBJECTIVE,
          goals: [
            { title: 'Micro goal 1', objective: 'Synthetic bookkeeping slice 1.' },
            { title: 'Micro goal 2', objective: 'Synthetic bookkeeping slice 2.' },
          ],
        });
        const first = await startNextUltragoal(cwd);
        const reconciled = await checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'complete',
          evidence: 'Actual planned work done for .omc/ultragoal/goals.json G001-micro-goal-1; validation complete; reviews clean.',
          claudeGoal: { goal: { objective: TASK_OBJECTIVE, status: 'complete' } },
          qualityGate: cleanQualityGate(),
        });
        expect(reconciled.aggregateCompletion?.status).toBe('complete');

        await addUltragoalGoal(cwd, { title: 'Follow-up', objective: 'Fix regression' });
        const plan = await readUltragoalPlan(cwd);
        expect(plan.goals.map((goal) => goal.title)).toContain('Follow-up');
      });
    });

    it('recordFinalReviewBlockers appends a blocker story to a plan completed by aggregate reconciliation when the refusal is not enabled', async () => {
      await withTempRepo(async (cwd) => {
        await createUltragoalPlan(cwd, {
          brief: TASK_OBJECTIVE,
          goals: [{ title: 'Micro goal 1', objective: 'Synthetic bookkeeping slice 1.' }],
        });
        const first = await startNextUltragoal(cwd);
        const reconciled = await checkpointUltragoal(cwd, {
          goalId: first.goal!.id,
          status: 'complete',
          evidence: 'Actual planned work done for .omc/ultragoal/goals.json G001-micro-goal-1; validation complete; reviews clean.',
          claudeGoal: { goal: { objective: TASK_OBJECTIVE, status: 'complete' } },
          qualityGate: cleanQualityGate(),
        });
        expect(reconciled.aggregateCompletion?.status).toBe('complete');

        const recorded = await recordFinalReviewBlockers(cwd, {
          goalId: first.goal!.id,
          title: 'Resolve final code-review blockers',
          objective: 'Fix final code-review blockers and rerun final gates.',
          evidence: 'code-review REQUEST CHANGES',
          claudeGoal: { goal: { objective: first.plan.claudeObjective!, status: 'active' } },
        });
        expect(recorded.addedGoal.title).toBe('Resolve final code-review blockers');
        const plan = await readUltragoalPlan(cwd);
        expect(plan.goals.length).toBe(2);
      });
    });

    it('keeps a bullet that repeats an earlier non-bullet line of the brief', () => {
      expect(deriveGoalCandidates('Fix login bug\n\n- Fix login bug\n- Add unit tests').map((goal) => goal.objective))
        .toEqual(['Fix login bug', 'Add unit tests']);
      expect(deriveGoalCandidates('Refactor auth module\n- Refactor auth module').map((goal) => goal.objective))
        .toEqual(['Refactor auth module']);
      expect(deriveGoalCandidates('- Alpha task\n- Alpha task\n- Beta task').map((goal) => goal.objective))
        .toEqual(['Alpha task', 'Beta task']);
    });
  });
});
