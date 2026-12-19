/**
 * Shared judgement of scripts/lib/ultragoal-plan.mjs, used by the Stop hook and the pre-tool /goal guard.
 * The hooks run the same functions, so these tests cover both copies of the rules.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLASSIFICATION_STALE_EVENTS } from '../ultragoal/artifacts.js';

interface PlanModule {
  ultragoalPlanTerminal(plan: unknown, planAware: boolean): boolean;
  currentBlockerClassification(planDir: string, activeGoalId: string): string | null;
  STALE_CLASSIFICATION_EVENTS: Set<string>;
}

// A dynamic import keeps the .mjs module out of the type checker; the functions are typed by the interface above.
let planModule: PlanModule;
let tmp = '';
beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'ultragoal-plan-terminal-'));
  const planModulePath = join(process.cwd(), 'scripts', 'lib', 'ultragoal-plan.mjs');
  planModule = (await import(pathToFileURL(planModulePath).href)) as PlanModule;
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function planDirWithLedger(name: string, rows: Array<Record<string, unknown>>): string {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ledger.jsonl'), rows.map((row) => JSON.stringify({ ts: '2026-12-19T00:00:00.000Z', ...row })).join('\n') + '\n');
  return dir;
}

describe('ultragoalPlanTerminal', () => {
  const done = { id: 'G001', status: 'complete' };
  const supersededPending = { id: 'G002', status: 'pending', steeringStatus: 'superseded' };

  it('without plan-aware judgement a superseded goal that never ran still keeps the plan open, as before', () => {
    expect(planModule.ultragoalPlanTerminal({ goals: [done, supersededPending] }, false)).toBe(false);
  });

  it('with plan-aware judgement a superseded goal is not counted', () => {
    expect(planModule.ultragoalPlanTerminal({ goals: [done, supersededPending] }, true)).toBe(true);
  });

  it('with plan-aware judgement the plan verdict decides first, both ways', () => {
    expect(planModule.ultragoalPlanTerminal({ resolved: false, goals: [done] }, true)).toBe(false);
    expect(planModule.ultragoalPlanTerminal({ resolved: true, goals: [{ id: 'G001', status: 'pending' }] }, true)).toBe(true);
  });

  it('without plan-aware judgement the plan verdict is not read', () => {
    expect(planModule.ultragoalPlanTerminal({ resolved: true, goals: [{ id: 'G001', status: 'pending' }] }, false)).toBe(false);
  });

  it('a missing plan is not terminal', () => {
    expect(planModule.ultragoalPlanTerminal(null, true)).toBe(false);
    expect(planModule.ultragoalPlanTerminal(null, false)).toBe(false);
  });
});

describe('blocker classification stale events of the hook copy', () => {
  it('lists the same events as the TypeScript copy in src/ultragoal/artifacts.ts', () => {
    expect([...planModule.STALE_CLASSIFICATION_EVENTS].sort()).toEqual([...CLASSIFICATION_STALE_EVENTS].sort());
  });

  it.each([...CLASSIFICATION_STALE_EVENTS])('a %s row after the classification makes it stale', (event) => {
    const dir = planDirWithLedger(`stale-${event}`, [
      { event: 'blocker_classified', goalId: 'G001-first', classification: 'human_blocked' },
      { event, goalId: 'G001-first' },
    ]);
    expect(planModule.currentBlockerClassification(dir, 'G001-first')).toBeNull();
  });

  it('a row that is not a state change keeps the classification valid', () => {
    const dir = planDirWithLedger('steer-row', [
      { event: 'blocker_classified', goalId: 'G001-first', classification: 'human_blocked' },
      { event: 'goal_added', goalId: 'G002-second' },
      { event: 'steering_rejected', goalId: 'G001-first' },
    ]);
    expect(planModule.currentBlockerClassification(dir, 'G001-first')).toBe('human_blocked');
  });

  it('a classification of a goal that is no longer the active goal is not acted on', () => {
    const dir = planDirWithLedger('other-goal', [
      { event: 'blocker_classified', goalId: 'G001-first', classification: 'human_blocked' },
    ]);
    expect(planModule.currentBlockerClassification(dir, 'G002-second')).toBeNull();
  });

  it('a missing ledger gives no classification', () => {
    expect(planModule.currentBlockerClassification(join(tmp, 'no-ledger'), 'G001-first')).toBeNull();
  });
});
