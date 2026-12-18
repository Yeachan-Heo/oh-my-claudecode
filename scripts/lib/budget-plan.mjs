/* global process, console, Buffer */
/**
 * Token budget plan across ultragoal goals (`omc budget`).
 *
 * The plan lives at <stateRoot>/state/budget/plan.json:
 *   { total, window: '24h' | '7d' | null, goals: { [goalId]: share }, createdAt, paused }
 * total is in tokens; each share is a fraction of total and the shares sum to at most 1.
 *
 * decideBudgetPlan() answers for the running goal, in this order:
 *   paused     the plan is paused
 *   blocked    no goal is running and a goal was blocked
 *   eligible   no running goal, or the running goal has no share in the plan
 *   throttled  the goal's share is spent within the window (remaining 0)
 *   eligible   otherwise, with the tokens left in its share
 * Usage counts the rows attributed to the goal (see usage-ledger.mjs) from the
 * later of plan creation and now minus the window.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { goalAt, goalWindows, millisOf, readGoalLedgers, readUsageRows, runningGoalOf } from './usage-ledger.mjs';

const WINDOW_MS = { '24h': 24 * 60 * 60 * 1000, '7d': 7 * 24 * 60 * 60 * 1000 };
const EPSILON = 1e-9;

export function budgetPlanPath(stateRoot) {
  return join(stateRoot, 'state', 'budget', 'plan.json');
}

export function readBudgetPlan(stateRoot) {
  const path = budgetPlanPath(stateRoot);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * Validates and writes a plan. Throws an Error with a user-facing message on invalid input.
 * @param {string} stateRoot
 * @param {{ total: number, window?: string|null, goals: Record<string, number>, paused?: boolean, nowMs?: number }} input
 */
export function writeBudgetPlan(stateRoot, input) {
  const { total, goals, paused = false, nowMs = Date.now() } = input;
  const window = input.window ?? null;
  if (!Number.isFinite(total) || total <= 0) throw new Error('--total must be a positive number of tokens');
  if (window !== null && !(window in WINDOW_MS)) throw new Error('--window must be 24h or 7d');
  const entries = Object.entries(goals ?? {});
  let sum = 0;
  for (const [id, share] of entries) {
    if (!Number.isFinite(share) || share <= 0 || share > 1) throw new Error(`share of ${id} must be above 0 and at most 1`);
    sum += share;
  }
  if (sum > 1 + EPSILON) throw new Error(`goal shares sum to ${sum}, above 1`);
  const plan = {
    total,
    window,
    goals: Object.fromEntries(entries),
    createdAt: new Date(nowMs).toISOString(),
    paused: Boolean(paused),
  };
  const path = budgetPlanPath(stateRoot);
  mkdirSync(join(stateRoot, 'state', 'budget'), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
  return plan;
}

/**
 * The decision for the running goal. Returns { decision, reason, remaining, goal }.
 * decision is one of eligible | throttled | paused | blocked.
 */
export function decideBudgetPlan({ stateRoot, nowMs = Date.now() }) {
  const plan = readBudgetPlan(stateRoot);
  if (!plan) return { decision: 'eligible', reason: 'no_plan', remaining: null, goal: null };
  if (plan.paused) return { decision: 'paused', reason: 'plan_paused', remaining: 0, goal: null };
  const windows = goalWindows(readGoalLedgers(stateRoot));
  const running = runningGoalOf(windows);
  if (running === null) {
    const blocked = [...windows.values()].find((goal) => goal.state === 'blocked');
    if (blocked) return { decision: 'blocked', reason: 'goal_blocked', remaining: 0, goal: blocked.id };
    return { decision: 'eligible', reason: 'no_active_goal', remaining: null, goal: null };
  }
  const share = plan.goals[running];
  if (share === undefined) return { decision: 'eligible', reason: 'goal_not_in_plan', remaining: null, goal: running };
  const createdMs = millisOf(plan.createdAt) ?? 0;
  const since = plan.window ? Math.max(createdMs, nowMs - WINDOW_MS[plan.window]) : createdMs;
  let spent = 0;
  for (const row of readUsageRows(stateRoot)) {
    const ms = millisOf(row.ts);
    if (ms === null || ms < since || ms > nowMs) continue;
    if (goalAt(windows, ms) !== running) continue;
    spent += row.input + row.output + row.cacheCreation + row.cacheRead;
  }
  const allotted = plan.total * share;
  if (spent >= allotted) return { decision: 'throttled', reason: 'goal_share_spent', remaining: 0, goal: running };
  return { decision: 'eligible', reason: 'within_share', remaining: Math.round(allotted - spent), goal: running };
}
