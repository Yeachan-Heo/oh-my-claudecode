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
import type { HudElementConfig, HudThresholds, TodoItem } from "./types.js";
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
export declare function advanceCostForecastState(state: CostForecastState | null, reading: CostReading): CostForecastState;
/**
 * Spent cost plus the projected rest of the run, in cents. The average step is
 * the spend since the base up to the last mark, divided by the steps completed
 * since the base (the last mark's completed count less the base's). Null when
 * there is no forecast: fewer than two completed steps, no mark, or no step left.
 */
export declare function projectCostCents(spentCents: number, done: number, total: number, state: CostForecastState): number | null;
export interface CostForecastSettings {
    /** The element is computed and shown. */
    enabled: boolean;
    /** Forecast above this many cents is flagged; null means no ceiling. */
    ceilingCents: number | null;
    /** Forecast above this many cents adds the model hint. */
    thresholdCents: number;
}
/**
 * The switch is OMC_COST_FORECAST=1 or showCostForecast. The ceiling is
 * OMC_BUDGET_CEILING, else thresholds.budgetWarning. The model hint threshold
 * is OMC_COST_THRESHOLD (default 5.00 USD).
 */
export declare function resolveCostForecastSettings(env: NodeJS.ProcessEnv, elements: Pick<HudElementConfig, "showCostForecast">, thresholds: Pick<HudThresholds, "budgetWarning">): CostForecastSettings;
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
/**
 * Advances the session's marks by this HUD read and returns what the element
 * shows. Null when there is no cost, no session id or no list. The state file
 * is written only when it changed. The HUD keeps rendering if it cannot be written.
 */
export declare function updateCostForecast(input: CostForecastInput): CostForecastView | null;
