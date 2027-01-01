import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  advanceCostForecastState,
  projectCostCents,
  resolveCostForecastSettings,
  updateCostForecast,
  type CostForecastSettings,
  type CostForecastState,
  type CostMark,
} from '../cost-forecast.js';
import { resolveSessionStatePaths } from '../../lib/worktree-paths.js';
import type { TodoItem } from '../types.js';

const todos = (completed: number, total = 5): TodoItem[] =>
  Array.from({ length: total }, (_, i) => ({
    content: `step ${i + 1}`,
    status: i < completed ? 'completed' : 'pending',
  }));

const abandoned = (count: number): TodoItem[] =>
  Array.from({ length: count }, (_, i) => ({ content: `dropped ${i + 1}`, status: 'abandoned' as const }));

const stateWith = (baseUsd: number, marks: CostMark[], baseDone = 0): CostForecastState => ({
  lastDone: marks.length,
  lastUsd: baseUsd,
  baseUsd,
  baseDone,
  marks,
});

describe('advanceCostForecastState', () => {
  const step = (state: CostForecastState | null, done: number, usd: number, total = 5) =>
    advanceCostForecastState(state, { done, total, usd });

  it('sets the base to the cost at the first read when there is no earlier state', () => {
    expect(step(null, 0, 3.0)).toEqual({ lastDone: 0, lastUsd: 3.0, baseUsd: 3.0, baseDone: 0, marks: [] });
  });

  it('records the completed count at the base when the first read already has steps done', () => {
    expect(step(null, 1, 0.5)).toEqual({ lastDone: 1, lastUsd: 0.5, baseUsd: 0.5, baseDone: 1, marks: [] });
  });

  it('records a mark with the cost at the moment the completed count grows, from the same base', () => {
    const state = step(step(null, 0, 3.0), 1, 3.4);
    expect(state.marks).toEqual([{ done: 1, usd: 3.4 }]);
    expect(state.baseUsd).toBe(3.0);
  });

  it('keeps the marks and the base while the count stays and tracks the latest cost', () => {
    const second = step(step(step(null, 0, 3.0), 1, 3.4), 2, 3.9);
    const later = step(second, 2, 4.0);
    expect(later.marks).toEqual([
      { done: 1, usd: 3.4 },
      { done: 2, usd: 3.9 },
    ]);
    expect(later.lastUsd).toBe(4.0);
    expect(later.baseUsd).toBe(3.0);
    expect(later.baseDone).toBe(0);
  });

  it('follows the cost while the list is empty, so the base is the cost before the list appears', () => {
    const state = step(step(null, 0, 2.0, 0), 0, 3.0, 0);
    expect(step(state, 0, 3.0).baseUsd).toBe(3.0);
  });

  it('starts the base at the first read that shows the list after an empty list, so steps done before it are not counted', () => {
    const first = step(step(null, 0, 1.0, 0), 2, 1.01);
    expect(first).toEqual({ lastDone: 2, lastUsd: 1.01, baseUsd: 1.01, baseDone: 2, marks: [] });
    expect(projectCostCents(101, 2, 5, first)).toBeNull();
    expect(projectCostCents(201, 3, 5, step(first, 3, 2.01))).toBe(401);
  });

  it('clears the marks and sets a new base when the cost falls (new session after /clear)', () => {
    const state = step(step(step(null, 0, 3.0), 2, 3.9), 2, 0.05);
    expect(state).toEqual({ lastDone: 2, lastUsd: 0.05, baseUsd: 0.05, baseDone: 2, marks: [] });
  });

  it('clears the marks and sets a new base when the completed count falls (new list)', () => {
    const state = step(step(step(null, 0, 3.0), 2, 3.9), 1, 3.95);
    expect(state).toEqual({ lastDone: 1, lastUsd: 3.95, baseUsd: 3.95, baseDone: 1, marks: [] });
  });

  it('clears the marks and sets a new base for an empty list', () => {
    const state = step(step(step(null, 0, 3.0), 2, 3.9), 0, 3.95, 0);
    expect(state).toEqual({ lastDone: 0, lastUsd: 3.95, baseUsd: 3.95, baseDone: 0, marks: [], awaitingList: true });
  });
});

describe('projectCostCents', () => {
  it('needs at least two completed steps', () => {
    expect(projectCostCents(340, 1, 5, stateWith(3.0, [{ done: 1, usd: 3.4 }]))).toBeNull();
  });

  it('adds the average spend per step on the list times the steps left to the spent cost', () => {
    expect(
      projectCostCents(
        390,
        2,
        5,
        stateWith(3.0, [
          { done: 1, usd: 3.4 },
          { done: 2, usd: 3.9 },
        ]),
      ),
    ).toBe(525);
  });

  it('counts the spend before the list out of the step average', () => {
    // 3.00 spent before the list, then 2 steps for 1.00: 0.50 per step, so 1.50 for 3 steps left.
    expect(projectCostCents(400, 2, 5, stateWith(3.0, [{ done: 2, usd: 4.0 }]))).toBe(550);
  });

  it('divides by the steps completed since the base, not by the cumulative completed count', () => {
    // Base at 4 steps done (3.20 spent). Step 5 cost 0.80, so 0.80 per step, 4.00 for 5 steps left.
    expect(projectCostCents(400, 5, 10, stateWith(3.2, [{ done: 5, usd: 4.0 }], 4))).toBe(800);
  });

  it('divides by the steps after the base when the base already had a step done', () => {
    // Base at 1 step done (0.40 spent). Step 2 cost 0.50, so 0.50 per step, 1.50 for 3 steps left.
    expect(projectCostCents(100, 2, 5, stateWith(0.4, [{ done: 2, usd: 0.9 }], 1))).toBe(250);
  });

  it('gives no forecast without a mark or with no step left', () => {
    expect(projectCostCents(100, 2, 5, stateWith(0.4, []))).toBeNull();
    expect(projectCostCents(480, 5, 5, stateWith(0.4, [{ done: 5, usd: 4.8 }]))).toBeNull();
  });
});

describe('resolveCostForecastSettings', () => {
  it('is off by default', () => {
    expect(resolveCostForecastSettings({}, {}, {}).enabled).toBe(false);
  });

  it('is on with OMC_COST_FORECAST=1 or showCostForecast', () => {
    expect(resolveCostForecastSettings({ OMC_COST_FORECAST: '1' }, {}, {}).enabled).toBe(true);
    expect(resolveCostForecastSettings({}, { showCostForecast: true }, {}).enabled).toBe(true);
    expect(resolveCostForecastSettings({ OMC_COST_FORECAST: '0' }, {}, {}).enabled).toBe(false);
  });

  it('lets OMC_COST_FORECAST=0 turn off an element that showCostForecast enables', () => {
    expect(resolveCostForecastSettings({ OMC_COST_FORECAST: '0' }, { showCostForecast: true }, {}).enabled).toBe(false);
  });

  it('lets OMC_COST_FORECAST=1 turn on an element that showCostForecast leaves off', () => {
    expect(resolveCostForecastSettings({ OMC_COST_FORECAST: '1' }, { showCostForecast: false }, {}).enabled).toBe(true);
  });

  it('leaves the switch to showCostForecast when OMC_COST_FORECAST is unset', () => {
    expect(resolveCostForecastSettings({}, { showCostForecast: true }, {}).enabled).toBe(true);
    expect(resolveCostForecastSettings({}, { showCostForecast: false }, {}).enabled).toBe(false);
  });

  it('takes the ceiling from OMC_BUDGET_CEILING first, then thresholds.budgetWarning, else none', () => {
    expect(resolveCostForecastSettings({ OMC_BUDGET_CEILING: '2.00' }, {}, { budgetWarning: 3 }).ceilingCents).toBe(200);
    expect(resolveCostForecastSettings({}, {}, { budgetWarning: 3 }).ceilingCents).toBe(300);
    expect(resolveCostForecastSettings({}, {}, {}).ceilingCents).toBeNull();
  });

  it('ignores an invalid ceiling and uses the default threshold of 5.00 USD', () => {
    expect(resolveCostForecastSettings({ OMC_BUDGET_CEILING: 'abc' }, {}, {}).ceilingCents).toBeNull();
    expect(resolveCostForecastSettings({ OMC_BUDGET_CEILING: '-1' }, {}, {}).ceilingCents).toBeNull();
    expect(resolveCostForecastSettings({}, {}, {}).thresholdCents).toBe(500);
  });

  it('reads the model hint threshold from OMC_COST_THRESHOLD and ignores invalid values', () => {
    expect(resolveCostForecastSettings({ OMC_COST_THRESHOLD: '2.00' }, {}, {}).thresholdCents).toBe(200);
    expect(resolveCostForecastSettings({ OMC_COST_THRESHOLD: 'x' }, {}, {}).thresholdCents).toBe(500);
  });
});

describe('updateCostForecast across HUD reads', () => {
  let dir: string;
  // Outside a git repo the state root is shared by the whole run, so each test gets its own session.
  let sessionId: string;
  const settings = (over: Partial<CostForecastSettings> = {}): CostForecastSettings => ({
    enabled: true,
    ceilingCents: null,
    thresholdCents: 500,
    ...over,
  });
  const statePath = (): string =>
    resolveSessionStatePaths('hud-cost', sessionId, dir, { fileName: 'hud-cost.json' }).sessionScoped;
  const read = (costUsd: number | undefined, done: number, s = settings(), total = 5) =>
    updateCostForecast({ directory: dir, sessionId, todos: todos(done, total), costUsd, settings: s });

  const readList = (costUsd: number, list: TodoItem[]) =>
    updateCostForecast({ directory: dir, sessionId, todos: list, costUsd, settings: settings() });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hud-cost-'));
    sessionId = randomUUID();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dirname(statePath()), { recursive: true, force: true });
  });

  it('forecasts from the spend on the list, not from the session cost before it', () => {
    // 3.00 is spent before the list (exploration) and the list is empty at that read.
    read(3.0, 0, settings(), 0);
    expect(read(3.0, 0)).toMatchObject({ spentCents: 300, done: 0, total: 5, forecastCents: null });
    expect(read(3.5, 1)).toMatchObject({ spentCents: 350, done: 1, total: 5, forecastCents: null });
    expect(read(4.0, 2)).toMatchObject({ spentCents: 400, done: 2, total: 5, forecastCents: 550 });
  });

  it('does not flag a forecast under the ceiling once the pre-list spend is excluded', () => {
    read(3.0, 0, settings(), 0);
    read(3.5, 1);
    expect(read(4.0, 2, settings({ ceilingCents: 800 }))).toMatchObject({ forecastCents: 550, overCeiling: false });
  });

  it('starts a new base for a second list in the same session', () => {
    read(3.0, 0, settings(), 0);
    read(3.0, 0);
    read(3.5, 1);
    read(4.0, 2);
    read(5.0, 5);
    expect(read(5.0, 0)).toMatchObject({ done: 0, forecastCents: null });
    read(5.5, 1);
    // Second list: base 5.00, 1.00 spent for 2 steps, so 0.50 per step, 1.50 for 3 steps left.
    expect(read(6.0, 2)).toMatchObject({ spentCents: 600, done: 2, total: 5, forecastCents: 750 });
  });

  it('flags a forecast over the ceiling and not one under it', () => {
    // Forecast 2.50: 1.00 spent, 0.50 per step (0.40 at 1 step done, 0.90 at 2) over the 3 steps left.
    read(0.4, 1);
    read(0.9, 2);
    expect(read(1.0, 2, settings({ ceilingCents: 150 }))).toMatchObject({ forecastCents: 250, overCeiling: true });
    expect(read(1.0, 2, settings({ ceilingCents: 300 }))).toMatchObject({ overCeiling: false });
  });

  it('averages the spend of the list when the first read already has a step done', () => {
    // Base 0.50 at 1 step done; step 2 at 1.00 is 0.50 per step, so 1.00 + 3 * 0.50 = 2.50.
    read(0.5, 1);
    expect(read(1.0, 2)).toMatchObject({ spentCents: 100, forecastCents: 250 });
  });

  it('sets the base at the completed count of a list that starts after a count drop', () => {
    // The list falls from 2 to 1 steps done at 1.20: that read is the base. Step 2 at 1.50 is 0.30 per step, 2.40 in all.
    read(0.4, 1);
    read(0.9, 2);
    read(1.2, 1);
    expect(read(1.5, 2)).toMatchObject({ spentCents: 150, forecastCents: 240 });
  });

  it('suggests a cheaper model only when the forecast passes the threshold', () => {
    read(0.4, 1);
    read(0.9, 2);
    expect(read(1.0, 2, settings({ thresholdCents: 150 }))).toMatchObject({ suggestCheaperModel: true });
    expect(read(1.0, 2)).toMatchObject({ suggestCheaperModel: false });
  });

  it('clears the marks after a cost drop and shows no forecast', () => {
    read(0.4, 1);
    read(0.9, 2);
    expect(read(0.05, 2)).toMatchObject({ spentCents: 5, forecastCents: null });
    expect(JSON.parse(readFileSync(statePath(), 'utf8'))).toMatchObject({ baseUsd: 0.05, baseDone: 2, marks: [] });
  });

  it('shows only the final cost once all steps are done', () => {
    read(0.4, 1);
    read(0.9, 2);
    expect(read(4.8, 5)).toMatchObject({ spentCents: 480, done: 5, forecastCents: null });
  });

  it('leaves an abandoned task out of total, done and the step average', () => {
    // Three steps and one abandoned task. Base 0.40 at 1 done; step 2 at 0.90 is 0.50 per step, 0.50 for the 1 step left.
    const list = (done: number) => [...todos(done, 3), ...abandoned(1)];
    readList(0.4, list(1));
    expect(readList(0.9, list(2))).toMatchObject({ spentCents: 90, done: 2, total: 3, forecastCents: 140 });
    expect(readList(1.2, list(3))).toMatchObject({ spentCents: 120, done: 3, total: 3, forecastCents: null });
  });

  it('shows only the final cost when every other task is abandoned', () => {
    expect(readList(0.4, [...todos(0, 1), ...abandoned(2)])).toMatchObject({ done: 0, total: 1, forecastCents: null });
    expect(readList(0.9, [...todos(1, 1), ...abandoned(2)])).toMatchObject({
      spentCents: 90,
      done: 1,
      total: 1,
      forecastCents: null,
    });
  });

  it('renders nothing when every task is abandoned', () => {
    expect(readList(0.4, abandoned(2))).toBeNull();
  });

  it('starts the base at the first list read after an empty read, also across HUD reads', () => {
    read(1.0, 0, settings(), 0);
    expect(read(1.01, 2)).toMatchObject({ spentCents: 101, done: 2, forecastCents: null });
    expect(read(2.01, 3)).toMatchObject({ spentCents: 201, done: 3, forecastCents: 401 });
  });

  it('clears the marks and renders nothing when the list is empty', () => {
    read(0.4, 1);
    read(0.9, 2);
    expect(read(0.95, 0, settings(), 0)).toBeNull();
    expect(JSON.parse(readFileSync(statePath(), 'utf8')).marks).toEqual([]);
  });

  it('returns null and writes no state without a cost or a session id', () => {
    expect(read(undefined, 1)).toBeNull();
    expect(existsSync(statePath())).toBe(false);
    expect(
      updateCostForecast({ directory: dir, sessionId: undefined, todos: todos(1), costUsd: 0.4, settings: settings() }),
    ).toBeNull();
    expect(
      existsSync(resolveSessionStatePaths('hud-cost', undefined, dir, { fileName: 'hud-cost.json' }).legacy),
    ).toBe(false);
  });

  it('treats an unreadable state file as empty instead of failing', () => {
    mkdirSync(dirname(statePath()), { recursive: true });
    writeFileSync(statePath(), '{"marks":');
    expect(read(0.4, 1)).toMatchObject({ spentCents: 40, forecastCents: null });
  });
});
