/**
 * OMC HUD - cost forecast element.
 *
 * Format: $1.00 -> ~$2.35 (2/5). Over the ceiling the forecast gets "!" and the
 * element the warning color. Above the threshold it gets " sonnet?", a hint to
 * use /model, never a model change. With no step left only the final cost shows.
 */
import type { CostForecastView } from "../cost-forecast.js";
export declare function renderCostForecast(view: CostForecastView): string | null;
