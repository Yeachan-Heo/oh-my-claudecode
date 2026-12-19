import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  EMPTY_COST_FORECAST_STATE,
  advanceCostForecastState,
  projectCostCents,
  resolveCostForecastSettings,
  updateCostForecast,
  type CostForecastSettings,
} from '../cost-forecast.js';
import { resolveSessionStatePaths } from '../../lib/worktree-paths.js';
import type { TodoItem } from '../types.js';

const todos = (completed: number, total = 5): TodoItem[] =>
  Array.from({ length: total }, (_, i) => ({
    content: `step ${i + 1}`,
    status: i < completed ? 'completed' : 'pending',
  }));

describe('advanceCostForecastState', () => {
  const step = (state: typeof EMPTY_COST_FORECAST_STATE, done: number, usd: number, total = 5) =>
    advanceCostForecastState(state, { done, total, usd });

  it('records a mark with the cost at the moment the completed count grows', () => {
    expect(step(EMPTY_COST_FORECAST_STATE, 1, 0.4).marks).toEqual([{ done: 1, usd: 0.4 }]);
  });

  it('keeps the marks while the count stays and tracks the latest cost', () => {
    const second = step(step(EMPTY_COST_FORECAST_STATE, 1, 0.4), 2, 0.9);
    const later = step(second, 2, 1.0);
    expect(later.marks).toEqual([
      { done: 1, usd: 0.4 },
      { done: 2, usd: 0.9 },
    ]);
    expect(later.lastUsd).toBe(1.0);
  });

  it('clears the marks when the cost falls (new session after /clear) and adds none', () => {
    const state = step(step(step(EMPTY_COST_FORECAST_STATE, 1, 0.4), 2, 0.9), 2, 0.05);
    expect(state.marks).toEqual([]);
  });

  it('clears the marks when the completed count falls (new list) and adds none', () => {
    const state = step(step(EMPTY_COST_FORECAST_STATE, 2, 0.9), 1, 0.95);
    expect(state.marks).toEqual([]);
  });

  it('clears the marks for an empty list', () => {
    const state = step(step(EMPTY_COST_FORECAST_STATE, 2, 0.9), 0, 0.95, 0);
    expect(state).toEqual({ lastDone: 0, lastUsd: 0.95, marks: [] });
  });
});

describe('projectCostCents', () => {
  it('needs at least two completed steps', () => {
    expect(projectCostCents(40, 1, 5, [{ done: 1, usd: 0.4 }])).toBeNull();
  });

  it('adds the average step cost times the steps left to the spent cost', () => {
    expect(
      projectCostCents(100, 2, 5, [
        { done: 1, usd: 0.4 },
        { done: 2, usd: 0.9 },
      ]),
    ).toBe(235);
  });

  it('gives no forecast without a mark or with no step left', () => {
    expect(projectCostCents(100, 2, 5, [])).toBeNull();
    expect(projectCostCents(480, 5, 5, [{ done: 5, usd: 4.8 }])).toBeNull();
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

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hud-cost-'));
    sessionId = randomUUID();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dirname(statePath()), { recursive: true, force: true });
  });

  it('forecasts the rest of the run from the cost at the last completed step', () => {
    expect(read(0.4, 1)).toMatchObject({ spentCents: 40, done: 1, total: 5, forecastCents: null });
    read(0.9, 2);
    expect(read(1.0, 2)).toMatchObject({ spentCents: 100, done: 2, total: 5, forecastCents: 235 });
  });

  it('flags a forecast over the ceiling and not one under it', () => {
    read(0.4, 1);
    read(0.9, 2);
    expect(read(1.0, 2, settings({ ceilingCents: 200 }))).toMatchObject({ overCeiling: true });
    expect(read(1.0, 2, settings({ ceilingCents: 300 }))).toMatchObject({ overCeiling: false });
  });

  it('suggests a cheaper model only when the forecast passes the threshold', () => {
    read(0.4, 1);
    read(0.9, 2);
    expect(read(1.0, 2, settings({ thresholdCents: 200 }))).toMatchObject({ suggestCheaperModel: true });
    expect(read(1.0, 2)).toMatchObject({ suggestCheaperModel: false });
  });

  it('clears the marks after a cost drop and shows no forecast', () => {
    read(0.4, 1);
    read(0.9, 2);
    expect(read(0.05, 2)).toMatchObject({ spentCents: 5, forecastCents: null });
    expect(JSON.parse(readFileSync(statePath(), 'utf8')).marks).toEqual([]);
  });

  it('shows only the final cost once all steps are done', () => {
    read(0.4, 1);
    read(0.9, 2);
    expect(read(4.8, 5)).toMatchObject({ spentCents: 480, done: 5, forecastCents: null });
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
