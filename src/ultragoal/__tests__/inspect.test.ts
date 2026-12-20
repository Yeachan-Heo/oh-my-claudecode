import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ultragoalCommand } from '../../cli/commands/ultragoal.js';
import { checkpointUltragoal, createUltragoalPlan, startNextUltragoal, UltragoalError } from '../artifacts.js';
import { inspectUltragoal, type UltragoalInspection } from '../inspect.js';

const T0 = '2026-05-04T10:00:00.000Z';
const T1 = '2026-05-04T10:01:00.000Z';
const T2 = '2026-05-04T10:02:00.000Z';
const T3 = '2026-05-04T10:03:00.000Z';
const FIRST = 'G001-first';
const SECOND = 'G002-second';
const VERSION = 'omc_ultragoal_inspection_v1';

type Json = Record<string, unknown>;

async function withSandbox<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'omc-ultragoal-inspect-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OMC_STATE_DIR: process.env.OMC_STATE_DIR };
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  try {
    return await run(cwd);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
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

function goal(id: string, status: string, extra: Json = {}): Json {
  return { id, title: id, objective: `Objective of ${id}.`, status, attempt: 1, createdAt: T0, updatedAt: T0, ...extra };
}

function goalsFile(goals: Json[], extra: Json = {}): Json {
  return {
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    briefPath: '.omc/ultragoal/brief.md',
    goalsPath: '.omc/ultragoal/goals.json',
    ledgerPath: '.omc/ultragoal/ledger.jsonl',
    claudeGoalMode: 'per_story',
    goals,
    ...extra,
  };
}

function entry(ts: string, event: string, extra: Json = {}): string {
  return JSON.stringify({ ts, event, ...extra });
}

async function writeState(cwd: string, goals: Json, ledger: string[]): Promise<void> {
  const dir = join(cwd, '.omc', 'ultragoal');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'goals.json'), `${JSON.stringify(goals, null, 2)}\n`);
  await writeFile(join(dir, 'ledger.jsonl'), ledger.map((line) => `${line}\n`).join(''));
}

// goals.json says FIRST is complete, but the ledger stops at goal_started: the crash window between writePlan and appendLedger.
function completedWithoutLedger(): { goals: Json; ledger: string[] } {
  return {
    goals: goalsFile([goal(FIRST, 'complete', { evidence: 'tests passed', completedAt: T2, updatedAt: T3 })], { updatedAt: T3 }),
    ledger: [
      entry(T0, 'plan_created', { message: '1 goal(s) created' }),
      entry(T1, 'goal_started', { goalId: FIRST, status: 'in_progress', message: 'Attempt 1' }),
    ],
  };
}

function consistentActive(): { goals: Json; ledger: string[] } {
  return {
    goals: goalsFile([goal(FIRST, 'in_progress', { attempt: 1, startedAt: T1 })], { activeGoalId: FIRST, updatedAt: T1 }),
    ledger: [
      entry(T0, 'plan_created', { message: '1 goal(s) created' }),
      entry(T1, 'goal_started', { goalId: FIRST, status: 'in_progress', message: 'Attempt 1' }),
    ],
  };
}

async function sha256(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

describe('inspectUltragoal', () => {
  it('reports a goal whose status in goals.json is ahead of the ledger and proposes the missing append', async () => {
    await withSandbox(async (cwd) => {
      const { goals, ledger } = completedWithoutLedger();
      await writeState(cwd, goals, ledger);

      const report = await inspectUltragoal(cwd);

      expect(report.version).toBe(VERSION);
      expect(report.findings).toEqual([{ code: 'R3', goalId: FIRST, expected: 'in_progress', actual: 'complete' }]);
      expect(report.recovery_decision).toBe(`append-ledger:${FIRST}:goal_completed`);
    });
  });

  it('reports nothing for a plan and ledger written by the real commands', async () => {
    await withSandbox(async (cwd) => {
      await createUltragoalPlan(cwd, {
        brief: 'brief',
        goals: [
          { title: 'First', objective: 'Complete first milestone.' },
          { title: 'Second', objective: 'Complete second milestone.' },
        ],
      });
      const first = await startNextUltragoal(cwd);
      await checkpointUltragoal(cwd, {
        goalId: first.goal!.id,
        status: 'complete',
        evidence: 'first milestone done',
        claudeGoal: { goal: { objective: first.plan.claudeObjective, status: 'active' } },
      });

      expect(await inspectUltragoal(cwd)).toEqual({ version: VERSION, findings: [], recovery_decision: 'none' });
    });
  });

  it('accepts an aggregate plan after aggregate_completed, where the story stays in_progress without activeGoalId', async () => {
    await withSandbox(async (cwd) => {
      const taskObjective = 'Fix the mismatch between Claude immutable completed /goal snapshots and OMC ultragoal checkpoint reconciliation.';
      await createUltragoalPlan(cwd, {
        brief: taskObjective,
        goals: [
          { title: 'First', objective: 'Synthetic slice 1.' },
          { title: 'Second', objective: 'Synthetic slice 2.' },
        ],
      });
      const first = await startNextUltragoal(cwd);
      const plan = await checkpointUltragoal(cwd, {
        goalId: first.goal!.id,
        status: 'complete',
        evidence: 'Actual planned work done for .omc/ultragoal/goals.json G001-first; validation complete; reviews clean.',
        claudeGoal: { goal: { objective: taskObjective, status: 'complete' } },
        qualityGate: cleanQualityGate(),
      });
      expect(plan.aggregateCompletion?.status).toBe('complete');
      expect(plan.activeGoalId).toBeUndefined();

      expect(await inspectUltragoal(cwd)).toEqual({ version: VERSION, findings: [], recovery_decision: 'none' });
    });
  });

  it('flags a second in_progress goal that is not the active one and leaves the decision to a human', async () => {
    await withSandbox(async (cwd) => {
      await writeState(
        cwd,
        goalsFile([goal(FIRST, 'in_progress'), goal(SECOND, 'in_progress')], { activeGoalId: FIRST, updatedAt: T2 }),
        [
          entry(T0, 'plan_created', { message: '2 goal(s) created' }),
          entry(T1, 'goal_started', { goalId: FIRST, status: 'in_progress', message: 'Attempt 1' }),
          entry(T2, 'goal_started', { goalId: SECOND, status: 'in_progress', message: 'Attempt 1' }),
        ],
      );

      const report = await inspectUltragoal(cwd);

      expect(report.findings).toEqual([{ code: 'R2', goalId: SECOND, expected: FIRST, actual: 'in_progress' }]);
      expect(report.recovery_decision).toBe('manual');
    });
  });

  it('reports an active goal that is complete, and an active goal id that is missing, as R1', async () => {
    await withSandbox(async (cwd) => {
      await writeState(
        cwd,
        goalsFile([goal(FIRST, 'complete', { evidence: 'tests passed', completedAt: T2, updatedAt: T2 })], { activeGoalId: FIRST, updatedAt: T2 }),
        [
          entry(T0, 'plan_created', { message: '1 goal(s) created' }),
          entry(T1, 'goal_started', { goalId: FIRST, status: 'in_progress', message: 'Attempt 1' }),
          entry(T2, 'goal_completed', { goalId: FIRST, status: 'complete', message: 'done' }),
        ],
      );
      expect((await inspectUltragoal(cwd)).findings).toEqual([{ code: 'R1', goalId: FIRST, expected: 'in_progress', actual: 'complete' }]);
    });

    await withSandbox(async (cwd) => {
      await writeState(cwd, goalsFile([goal(FIRST, 'pending')], { activeGoalId: 'G009-missing', updatedAt: T0 }), [
        entry(T0, 'plan_created', { message: '1 goal(s) created' }),
      ]);
      expect((await inspectUltragoal(cwd)).findings).toEqual([{ code: 'R1', goalId: 'G009-missing', expected: 'in_progress', actual: 'missing' }]);
    });
  });

  it('accepts a second in_progress goal after aggregate_completed only for the aggregate goal, and reports the others as R2', async () => {
    await withSandbox(async (cwd) => {
      await writeState(
        cwd,
        goalsFile([goal(FIRST, 'in_progress'), goal(SECOND, 'in_progress')], { updatedAt: T3 }),
        [
          entry(T0, 'plan_created', { message: '2 goal(s) created' }),
          entry(T1, 'goal_started', { goalId: FIRST, status: 'in_progress', message: 'Attempt 1' }),
          entry(T2, 'goal_started', { goalId: SECOND, status: 'in_progress', message: 'Attempt 1' }),
          entry(T3, 'aggregate_completed', { goalId: FIRST, message: 'aggregate' }),
        ],
      );

      const report = await inspectUltragoal(cwd);

      expect(report.findings).toContainEqual({ code: 'R2', goalId: SECOND, expected: 'no in_progress goal', actual: 'in_progress' });
      expect(report.findings.some((finding) => finding.code === 'R2' && finding.goalId === FIRST)).toBe(false);
    });
  });

  it('decides manual, not append-ledger, when the plan is not newer than the ledger', async () => {
    await withSandbox(async (cwd) => {
      const { ledger } = completedWithoutLedger();
      await writeState(cwd, goalsFile([goal(FIRST, 'complete', { evidence: 'tests passed', completedAt: T2, updatedAt: T3 })], { updatedAt: T0 }), ledger);

      const report = await inspectUltragoal(cwd);

      expect(report.findings).toEqual([{ code: 'R3', goalId: FIRST, expected: 'in_progress', actual: 'complete' }]);
      expect(report.recovery_decision).toBe('manual');
    });
  });

  it('decides manual when two goals disagree, when a finding is not R3, and when the status has no ledger event', async () => {
    await withSandbox(async (cwd) => {
      await writeState(
        cwd,
        goalsFile([goal(FIRST, 'complete', { evidence: 'a' }), goal(SECOND, 'complete', { evidence: 'b' })], { updatedAt: T3 }),
        [
          entry(T0, 'plan_created', { message: '2 goal(s) created' }),
          entry(T1, 'goal_started', { goalId: FIRST, status: 'in_progress', message: 'Attempt 1' }),
          entry(T2, 'goal_started', { goalId: SECOND, status: 'in_progress', message: 'Attempt 1' }),
        ],
      );
      expect((await inspectUltragoal(cwd)).recovery_decision).toBe('manual');
    });

    await withSandbox(async (cwd) => {
      const { ledger } = completedWithoutLedger();
      await writeState(cwd, goalsFile([goal(FIRST, 'complete', { updatedAt: T3 })], { updatedAt: T3 }), ledger);
      const report = await inspectUltragoal(cwd);
      expect(report.findings.map((finding) => finding.code).sort()).toEqual(['R3', 'R4']);
      expect(report.recovery_decision).toBe('manual');
    });

    await withSandbox(async (cwd) => {
      const { ledger } = completedWithoutLedger();
      await writeState(cwd, goalsFile([goal(FIRST, 'blocked', { updatedAt: T3 })], { updatedAt: T3 }), ledger);
      const report = await inspectUltragoal(cwd);
      expect(report.findings).toEqual([{ code: 'R3', goalId: FIRST, expected: 'in_progress', actual: 'blocked' }]);
      expect(report.recovery_decision).toBe('manual');
    });
  });

  it('throws an UltragoalError, not a raw parse error, when goals.json is truncated', async () => {
    await withSandbox(async (cwd) => {
      const dir = join(cwd, '.omc', 'ultragoal');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'goals.json'), '{"version":1,"goals":[{"id":"G001"');
      await writeFile(join(dir, 'ledger.jsonl'), '');

      await expect(inspectUltragoal(cwd)).rejects.toBeInstanceOf(UltragoalError);
    });
  });

  it('flags a corrupt ledger line and still reports the rest of the ledger', async () => {
    await withSandbox(async (cwd) => {
      await writeState(
        cwd,
        goalsFile([goal(FIRST, 'in_progress')], { activeGoalId: FIRST, updatedAt: T1 }),
        [
          entry(T0, 'plan_created', { message: '1 goal(s) created' }),
          '{"ts":"2026-05-04T10:00:30.000Z","event":',
          entry(T1, 'goal_started', { goalId: FIRST, status: 'in_progress', message: 'Attempt 1' }),
        ],
      );

      const report = await inspectUltragoal(cwd);

      expect(report.findings).toEqual([
        { code: 'R7', goalId: null, expected: 'one JSON object with ts and event per line', actual: 'line 2' },
      ]);
      expect(report.recovery_decision).toBe('manual');
    });
  });

  it('flags a complete goal without evidence', async () => {
    await withSandbox(async (cwd) => {
      await writeState(
        cwd,
        goalsFile([goal(FIRST, 'complete', { evidence: '', completedAt: T2 })], { updatedAt: T2 }),
        [
          entry(T0, 'plan_created', { message: '1 goal(s) created' }),
          entry(T1, 'goal_started', { goalId: FIRST, status: 'in_progress', message: 'Attempt 1' }),
          entry(T2, 'goal_completed', { goalId: FIRST, status: 'complete', evidence: '' }),
        ],
      );

      const report = await inspectUltragoal(cwd);

      expect(report.findings).toEqual([{ code: 'R4', goalId: FIRST, expected: 'non-empty evidence', actual: 'empty' }]);
      expect(report.recovery_decision).toBe('manual');
    });
  });

  it('flags ledger timestamps that go backwards', async () => {
    await withSandbox(async (cwd) => {
      await writeState(
        cwd,
        goalsFile([goal(FIRST, 'in_progress')], { activeGoalId: FIRST, updatedAt: T1 }),
        [
          entry(T1, 'plan_created', { message: '1 goal(s) created' }),
          entry(T0, 'goal_started', { goalId: FIRST, status: 'in_progress', message: 'Attempt 1' }),
        ],
      );

      const report = await inspectUltragoal(cwd);

      expect(report.findings).toEqual([{ code: 'R6', goalId: FIRST, expected: `at or after ${T1}`, actual: T0 }]);
      expect(report.recovery_decision).toBe('manual');
    });
  });

  it('flags an aggregateCompletion that has no aggregate_completed event in the ledger', async () => {
    await withSandbox(async (cwd) => {
      await writeState(
        cwd,
        goalsFile([goal(FIRST, 'in_progress')], {
          activeGoalId: FIRST,
          aggregateCompletion: { status: 'complete', completedAt: T1, evidence: 'done' },
          updatedAt: T1,
        }),
        [
          entry(T0, 'plan_created', { message: '1 goal(s) created' }),
          entry(T0, 'goal_started', { goalId: FIRST, status: 'in_progress', message: 'Attempt 1' }),
        ],
      );

      const report = await inspectUltragoal(cwd);

      expect(report.findings).toEqual([
        { code: 'R5', goalId: null, expected: 'aggregateCompletion absent', actual: 'aggregateCompletion present' },
      ]);
      expect(report.recovery_decision).toBe('manual');
    });
  });

  it('does not change goals.json or ledger.jsonl', async () => {
    await withSandbox(async (cwd) => {
      const { goals, ledger } = completedWithoutLedger();
      await writeState(cwd, goals, ledger);
      const goalsPath = join(cwd, '.omc', 'ultragoal', 'goals.json');
      const ledgerPath = join(cwd, '.omc', 'ultragoal', 'ledger.jsonl');
      const before = [await sha256(goalsPath), await sha256(ledgerPath)];

      await inspectUltragoal(cwd);

      expect([await sha256(goalsPath), await sha256(ledgerPath)]).toEqual(before);
    });
  });
});

async function runCli(cwd: string, args: string[], switchValue: string | undefined): Promise<{ out: string; err: string; exitCode: number }> {
  const original = process.cwd();
  const originalSwitch = process.env.OMC_ULTRAGOAL_INSPECT;
  const out: string[] = [];
  const err: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { out.push(values.map(String).join(' ')); });
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => { err.push(values.map(String).join(' ')); });
  process.chdir(cwd);
  if (switchValue === undefined) delete process.env.OMC_ULTRAGOAL_INSPECT;
  else process.env.OMC_ULTRAGOAL_INSPECT = switchValue;
  process.exitCode = undefined;
  try {
    await ultragoalCommand(args);
    return { out: out.join('\n'), err: err.join('\n'), exitCode: process.exitCode ?? 0 };
  } finally {
    process.chdir(original);
    if (originalSwitch === undefined) delete process.env.OMC_ULTRAGOAL_INSPECT;
    else process.env.OMC_ULTRAGOAL_INSPECT = originalSwitch;
    logSpy.mockRestore();
    errorSpy.mockRestore();
    process.exitCode = undefined;
  }
}

describe('omc ultragoal inspect (CLI)', () => {
  it('is an unknown command unless OMC_ULTRAGOAL_INSPECT=1', async () => {
    await withSandbox(async (cwd) => {
      const { goals, ledger } = consistentActive();
      await writeState(cwd, goals, ledger);

      const run = await runCli(cwd, ['inspect'], undefined);

      expect(run.err).toMatch(/Unknown ultragoal command: inspect/);
      expect(run.out).toBe('');
      expect(run.exitCode).toBe(1);
    });
  });

  it('prints the JSON report and exits 1 when goals.json and the ledger disagree', async () => {
    await withSandbox(async (cwd) => {
      const { goals, ledger } = completedWithoutLedger();
      await writeState(cwd, goals, ledger);

      const run = await runCli(cwd, ['inspect', '--json'], '1');
      const payload = JSON.parse(run.out) as UltragoalInspection;

      expect(payload.findings).toHaveLength(1);
      expect(payload.recovery_decision).toBe(`append-ledger:${FIRST}:goal_completed`);
      expect(run.exitCode).toBe(1);
    });
  });

  it('prints an error and exits 1, not a stack trace, when goals.json is truncated', async () => {
    await withSandbox(async (cwd) => {
      const dir = join(cwd, '.omc', 'ultragoal');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'goals.json'), '{"version":1,"goals":[{"id":"G001"');
      await writeFile(join(dir, 'ledger.jsonl'), '');

      const run = await runCli(cwd, ['inspect', '--json'], '1');

      expect(run.exitCode).toBe(1);
      expect(run.err).toContain('goals.json');
      expect(run.err).not.toContain('SyntaxError');
    });
  });

  it('exits 0 when the plan and ledger agree', async () => {
    await withSandbox(async (cwd) => {
      const { goals, ledger } = consistentActive();
      await writeState(cwd, goals, ledger);

      const run = await runCli(cwd, ['inspect', '--json'], '1');
      const payload = JSON.parse(run.out) as UltragoalInspection;

      expect(payload).toEqual({ version: VERSION, findings: [], recovery_decision: 'none' });
      expect(run.exitCode).toBe(0);
    });
  });
});
