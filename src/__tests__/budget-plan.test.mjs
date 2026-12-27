// Budget plan across ultragoal goals (scripts/lib/budget-plan.mjs).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { decideBudgetPlan, readBudgetPlan, writeBudgetPlan } from '../../scripts/lib/budget-plan.mjs';

const dirs = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse('2026-12-18T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const HOUR = 60 * 60 * 1000;

function fixture({ events = [], rows = [] }) {
  const root = mkdtempSync(join(tmpdir(), 'omc-budget-plan-'));
  dirs.push(root);
  mkdirSync(join(root, 'ultragoal'), { recursive: true });
  writeFileSync(join(root, 'ultragoal', 'ledger.jsonl'), events.map((event) => JSON.stringify(event)).join('\n') + (events.length ? '\n' : ''));
  mkdirSync(join(root, 'usage'), { recursive: true });
  writeFileSync(join(root, 'usage', 's1.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''));
  return root;
}

function row(ts, output, id = `m-${ts}`) {
  return { ts, id, agent: 'main', model: 'm-x', input: 0, output, cacheCreation: 0, cacheRead: 0, session: 's1' };
}

describe('budget plan decision', () => {
  it('throttles the running goal once its share is spent', () => {
    const root = fixture({
      events: [{ ts: iso(NOW - 2 * HOUR), event: 'goal_started', goalId: 'G001' }],
      rows: [row(iso(NOW - HOUR), 600)],
    });
    writeBudgetPlan(root, { total: 1000, goals: { G001: 0.5, G002: 0.5 }, nowMs: NOW - 3 * HOUR });
    expect(decideBudgetPlan({ stateRoot: root, nowMs: NOW })).toEqual({
      decision: 'throttled',
      reason: 'goal_share_spent',
      remaining: 0,
      goal: 'G001',
    });
  });

  it('keeps the running goal eligible with the tokens left in its share', () => {
    const root = fixture({
      events: [
        { ts: iso(NOW - 2 * HOUR), event: 'goal_started', goalId: 'G001' },
        { ts: iso(NOW - HOUR), event: 'goal_completed', goalId: 'G001' },
        { ts: iso(NOW - HOUR), event: 'goal_started', goalId: 'G002' },
      ],
      rows: [row(iso(NOW - 30 * 60 * 1000), 100)],
    });
    writeBudgetPlan(root, { total: 1000, goals: { G001: 0.5, G002: 0.5 }, nowMs: NOW - 3 * HOUR });
    const decision = decideBudgetPlan({ stateRoot: root, nowMs: NOW });
    expect(decision.decision).toBe('eligible');
    expect(decision.remaining).toBe(400);
    expect(decision.goal).toBe('G002');
  });

  it('does not count usage older than the window', () => {
    const root = fixture({
      events: [{ ts: iso(NOW - 30 * HOUR), event: 'goal_started', goalId: 'G001' }],
      rows: [row(iso(NOW - 25 * HOUR), 600)],
    });
    writeBudgetPlan(root, { total: 1000, window: '24h', goals: { G001: 0.5 }, nowMs: NOW - 48 * HOUR });
    expect(decideBudgetPlan({ stateRoot: root, nowMs: NOW })).toMatchObject({ decision: 'eligible', remaining: 500 });
  });

  it('pauses the plan and blocks when the last goal was blocked', () => {
    const paused = fixture({ events: [{ ts: iso(NOW - HOUR), event: 'goal_started', goalId: 'G001' }] });
    writeBudgetPlan(paused, { total: 1000, goals: { G001: 0.5 }, paused: true, nowMs: NOW - 2 * HOUR });
    expect(decideBudgetPlan({ stateRoot: paused, nowMs: NOW }).decision).toBe('paused');

    const blocked = fixture({
      events: [
        { ts: iso(NOW - 2 * HOUR), event: 'goal_started', goalId: 'G001' },
        { ts: iso(NOW - HOUR), event: 'goal_blocked', goalId: 'G001' },
      ],
    });
    writeBudgetPlan(blocked, { total: 1000, goals: { G001: 0.5 }, nowMs: NOW - 3 * HOUR });
    expect(decideBudgetPlan({ stateRoot: blocked, nowMs: NOW })).toMatchObject({ decision: 'blocked', reason: 'goal_blocked', goal: 'G001' });
  });

  it('rejects shares that sum above 1 and writes nothing', () => {
    const root = fixture({});
    expect(() => writeBudgetPlan(root, { total: 1000, goals: { G001: 0.6, G002: 0.6 } })).toThrow(/above 1/);
    expect(readBudgetPlan(root)).toBeNull();
  });
});
