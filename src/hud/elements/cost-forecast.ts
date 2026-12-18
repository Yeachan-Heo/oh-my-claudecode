/**
 * OMC HUD - cost forecast element.
 *
 * Format: $1.00 -> ~$2.35 (2/5). Over the ceiling the forecast gets "!" and the
 * element the warning color. Above the threshold it gets " sonnet?", a hint to
 * use /model, never a model change. With no step left only the final cost shows.
 */

import type { CostForecastView } from "../cost-forecast.js";
import { yellow } from "../colors.js";

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function renderCostForecast(view: CostForecastView): string | null {
  if (view.total === 0) return null;

  let text = dollars(view.spentCents);
  if (view.forecastCents !== null) {
    text += ` -> ~${dollars(view.forecastCents)}${view.overCeiling ? "!" : ""}`;
  }
  text += ` (${view.done}/${view.total})`;
  if (view.suggestCheaperModel) text += " sonnet?";

  return view.overCeiling ? yellow(text) : text;
}
