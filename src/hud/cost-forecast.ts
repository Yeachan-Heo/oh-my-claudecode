/**
 * OMC HUD - cost forecast for the rest of a run.
 *
 * Rule ported from claude-octopus (MIT), .claude/skills/skill-cost-projections/SKILL.md:
 * a forecast needs at least two completed steps. It is the spent cost plus the
 * average cost of a completed step times the steps still to do. The average is
 * the session cost recorded when the completed count last grew, divided by that
 * count. Comparisons run in whole cents.
 *
 * Session cost comes from the statusline stdin (cost.total_cost_usd), which
 * restarts at /clear. A cost drop or a drop in completed steps clears the marks.
 */

import { readFileSync, mkdirSync } from "fs";
import { dirname } from "path";
import { resolveSessionStatePaths } from "../lib/worktree-paths.js";
import { atomicWriteJsonSync } from "../lib/atomic-write.js";
import type { HudElementConfig, HudThresholds, TodoItem } from "./types.js";

/** Model hint threshold when OMC_COST_THRESHOLD is unset or invalid. */
const DEFAULT_COST_THRESHOLD_USD = 5;

const STATE_FILE_NAME = "hud-cost.json";

export interface CostMark {
  /** Completed steps when the mark was taken. */
  done: number;
  /** Session cost (USD) at that moment. */
  usd: number;
}

export interface CostForecastState {
  /** Completed count at the previous HUD read. */
  lastDone: number;
  /** Session cost (USD) at the previous HUD read. */
  lastUsd: number;
  marks: CostMark[];
}

export const EMPTY_COST_FORECAST_STATE: CostForecastState = { lastDone: 0, lastUsd: 0, marks: [] };

export interface CostReading {
  done: number;
  total: number;
  usd: number;
}

/**
 * Advances the marks by one HUD read. A mark is added when the completed count
 * grows. The marks are cleared, without a new mark, when the cost or the
 * completed count falls (new session or new list) and when the list is empty.
 */
export function advanceCostForecastState(state: CostForecastState, reading: CostReading): CostForecastState {
  const { done, total, usd } = reading;
  if (total === 0) return { lastDone: 0, lastUsd: usd, marks: [] };
  if (done < state.lastDone || usd < state.lastUsd) return { lastDone: done, lastUsd: usd, marks: [] };
  const marks = done > state.lastDone ? [...state.marks, { done, usd }] : state.marks;
  return { lastDone: done, lastUsd: usd, marks };
}

/**
 * Spent cost plus the projected rest of the run, in cents. Null when there is
 * no forecast: fewer than two completed steps, no mark, or no step left.
 */
export function projectCostCents(spentCents: number, done: number, total: number, marks: CostMark[]): number | null {
  const last = marks[marks.length - 1];
  if (!last || done < 2 || total <= done) return null;
  const lastCents = Math.round(last.usd * 100);
  return spentCents + Math.round((lastCents * (total - done)) / last.done);
}

export interface CostForecastSettings {
  /** The element is computed and shown. */
  enabled: boolean;
  /** Forecast above this many cents is flagged; null means no ceiling. */
  ceilingCents: number | null;
  /** Forecast above this many cents adds the model hint. */
  thresholdCents: number;
}

function positiveUsd(value: unknown): number | null {
  const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * The switch is OMC_COST_FORECAST=1 or showCostForecast. The ceiling is
 * OMC_BUDGET_CEILING, else thresholds.budgetWarning. The model hint threshold
 * is OMC_COST_THRESHOLD (default 5.00 USD).
 */
export function resolveCostForecastSettings(
  env: NodeJS.ProcessEnv,
  elements: Pick<HudElementConfig, "showCostForecast">,
  thresholds: Pick<HudThresholds, "budgetWarning">,
): CostForecastSettings {
  const ceilingUsd = positiveUsd(env.OMC_BUDGET_CEILING) ?? positiveUsd(thresholds.budgetWarning);
  const thresholdUsd = positiveUsd(env.OMC_COST_THRESHOLD) ?? DEFAULT_COST_THRESHOLD_USD;
  return {
    enabled: env.OMC_COST_FORECAST === "1" || elements.showCostForecast === true,
    ceilingCents: ceilingUsd === null ? null : toCents(ceilingUsd),
    thresholdCents: toCents(thresholdUsd),
  };
}

export interface CostForecastView {
  spentCents: number;
  done: number;
  total: number;
  /** Projected cost of the whole run in cents; null when there is no forecast. */
  forecastCents: number | null;
  overCeiling: boolean;
  suggestCheaperModel: boolean;
}

export interface CostForecastInput {
  directory: string;
  sessionId: string | undefined;
  todos: TodoItem[];
  costUsd: number | undefined;
  settings: CostForecastSettings;
}

function toCents(usd: number): number {
  return Math.round(usd * 100);
}

function isCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function isUsd(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseState(raw: unknown): CostForecastState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { lastDone, lastUsd, marks } = raw as Record<string, unknown>;
  if (!isCount(lastDone) || !isUsd(lastUsd) || !Array.isArray(marks)) return null;
  const parsed: CostMark[] = [];
  for (const mark of marks) {
    if (typeof mark !== "object" || mark === null) return null;
    const { done, usd } = mark as Record<string, unknown>;
    if (!isCount(done) || done < 1 || !isUsd(usd)) return null;
    parsed.push({ done, usd });
  }
  return { lastDone, lastUsd, marks: parsed };
}

function readState(path: string): CostForecastState | null {
  try {
    return parseState(JSON.parse(readFileSync(path, "utf-8")));
  } catch {
    return null;
  }
}

/**
 * Advances the session's marks by this HUD read and returns what the element
 * shows. Null when there is no cost, no session id or no list. The state file
 * is written only when it changed. The HUD keeps rendering if it cannot be written.
 */
export function updateCostForecast(input: CostForecastInput): CostForecastView | null {
  const { directory, sessionId, todos, costUsd, settings } = input;
  if (!sessionId || costUsd === undefined || !Number.isFinite(costUsd) || costUsd < 0) return null;

  let path: string;
  try {
    path = resolveSessionStatePaths("hud-cost", sessionId, directory, { fileName: STATE_FILE_NAME }).sessionScoped;
  } catch {
    return null;
  }

  const previous = readState(path) ?? EMPTY_COST_FORECAST_STATE;
  const total = todos.length;
  const done = todos.filter((todo) => todo.status === "completed").length;
  const next = advanceCostForecastState(previous, { done, total, usd: costUsd });
  if (JSON.stringify(next) !== JSON.stringify(previous)) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      atomicWriteJsonSync(path, next);
    } catch {
      // Silent failure: the forecast is recomputed on the next read.
    }
  }

  if (total === 0) return null;
  const spentCents = toCents(costUsd);
  const forecastCents = projectCostCents(spentCents, done, total, next.marks);
  return {
    spentCents,
    done,
    total,
    forecastCents,
    overCeiling: forecastCents !== null && settings.ceilingCents !== null && forecastCents > settings.ceilingCents,
    suggestCheaperModel: forecastCents !== null && forecastCents > settings.thresholdCents,
  };
}
