/**
 * OMC HUD - cost forecast for the rest of a run.
 *
 * Rule ported from claude-octopus (MIT), .claude/skills/skill-cost-projections/SKILL.md:
 * a forecast needs at least two completed steps. It is the spent cost plus the
 * average cost of a completed step times the steps still to do. The average is
 * the cost spent on the list since its base, divided by the steps completed since
 * the base. Abandoned tasks are not steps and count in neither total nor done.
 * The base is the session cost and the completed count at the first read
 * that shows the list: the first read ever, the first read after an empty list, or
 * the first read after a reset. So spend and steps before the list are not counted. Comparisons run in whole cents.
 *
 * Session cost comes from the statusline stdin (cost.total_cost_usd), which
 * restarts at /clear. A cost drop, a drop in completed steps or an empty list
 * clears the marks and sets a new base.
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
  /** Session cost (USD) that the spend on the current list is measured from. */
  baseUsd: number;
  /** Completed count at the base: steps done before the base are not in the average. */
  baseDone: number;
  marks: CostMark[];
  /** Set by an empty list: the next read that shows the list sets the base to that read. */
  awaitingList?: true;
}

export interface CostReading {
  done: number;
  total: number;
  usd: number;
}

/**
 * Advances the marks by one HUD read. A mark is added when the completed count
 * grows. A reset clears the marks, adds none, and sets a new base to the current
 * cost and completed count: no previous state, a cost drop (new session) or a drop
 * in the completed count (new list). An empty list clears the marks too, but leaves
 * the base awaiting: while the list is empty the base follows the cost and count,
 * and the first read that shows the list sets the base to that read, so steps
 * completed before the list appeared are not counted.
 */
export function advanceCostForecastState(
  state: CostForecastState | null,
  reading: CostReading,
): CostForecastState {
  const { done, total, usd } = reading;
  if (total === 0) {
    return { lastDone: done, lastUsd: usd, baseUsd: usd, baseDone: done, marks: [], awaitingList: true };
  }
  if (state === null || state.awaitingList || done < state.lastDone || usd < state.lastUsd) {
    return { lastDone: done, lastUsd: usd, baseUsd: usd, baseDone: done, marks: [] };
  }
  const marks = done > state.lastDone ? [...state.marks, { done, usd }] : state.marks;
  return { lastDone: done, lastUsd: usd, baseUsd: state.baseUsd, baseDone: state.baseDone, marks };
}

/**
 * Spent cost plus the projected rest of the run, in cents. The average step is
 * the spend since the base up to the last mark, divided by the steps completed
 * since the base (the last mark's completed count less the base's). Null when
 * there is no forecast: fewer than two completed steps, no mark, or no step left.
 */
export function projectCostCents(
  spentCents: number,
  done: number,
  total: number,
  state: CostForecastState,
): number | null {
  const last = state.marks[state.marks.length - 1];
  if (!last || done < 2 || total <= done) return null;
  const steps = last.done - state.baseDone;
  if (steps < 1) return null;
  const spendCents = toCents(last.usd) - toCents(state.baseUsd);
  return spentCents + Math.round((spendCents * (total - done)) / steps);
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
 * OMC_COST_FORECAST=1 turns the element on and OMC_COST_FORECAST=0 turns it off, whatever showCostForecast says;
 * unset, showCostForecast decides. The ceiling is OMC_BUDGET_CEILING, else thresholds.budgetWarning. The model hint
 * threshold is OMC_COST_THRESHOLD (default 5.00 USD).
 */
export function resolveCostForecastSettings(
  env: NodeJS.ProcessEnv,
  elements: Pick<HudElementConfig, "showCostForecast">,
  thresholds: Pick<HudThresholds, "budgetWarning">,
): CostForecastSettings {
  const ceilingUsd = positiveUsd(env.OMC_BUDGET_CEILING) ?? positiveUsd(thresholds.budgetWarning);
  const thresholdUsd = positiveUsd(env.OMC_COST_THRESHOLD) ?? DEFAULT_COST_THRESHOLD_USD;
  return {
    enabled: env.OMC_COST_FORECAST === "1" || (env.OMC_COST_FORECAST !== "0" && elements.showCostForecast === true),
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
  const { lastDone, lastUsd, baseUsd, baseDone, marks, awaitingList } = raw as Record<string, unknown>;
  if (!isCount(lastDone) || !isUsd(lastUsd) || !isUsd(baseUsd) || !isCount(baseDone) || !Array.isArray(marks)) return null;
  const parsed: CostMark[] = [];
  for (const mark of marks) {
    if (typeof mark !== "object" || mark === null) return null;
    const { done, usd } = mark as Record<string, unknown>;
    if (!isCount(done) || done < 1 || !isUsd(usd)) return null;
    parsed.push({ done, usd });
  }
  const state: CostForecastState = { lastDone, lastUsd, baseUsd, baseDone, marks: parsed };
  return awaitingList === true ? { ...state, awaitingList: true } : state;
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

  const previous = readState(path);
  // Abandoned tasks are not steps: they count neither in total nor in done, so the forecast leaves them out.
  const steps = todos.filter((todo) => todo.status !== "abandoned");
  const total = steps.length;
  const done = steps.filter((todo) => todo.status === "completed").length;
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
  const forecastCents = projectCostCents(spentCents, done, total, next);
  return {
    spentCents,
    done,
    total,
    forecastCents,
    overCeiling: forecastCents !== null && settings.ceilingCents !== null && forecastCents > settings.ceilingCents,
    suggestCheaperModel: forecastCents !== null && forecastCents > settings.thresholdCents,
  };
}
