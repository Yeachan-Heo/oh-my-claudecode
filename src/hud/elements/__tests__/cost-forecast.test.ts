import { describe, it, expect } from 'vitest';
import { renderCostForecast } from '../cost-forecast.js';
import type { CostForecastView } from '../../cost-forecast.js';
import { yellow } from '../../colors.js';

const view = (overrides: Partial<CostForecastView> = {}): CostForecastView => ({
  spentCents: 100,
  done: 2,
  total: 5,
  forecastCents: 235,
  overCeiling: false,
  suggestCheaperModel: false,
  ...overrides,
});

describe('renderCostForecast', () => {
  it('shows only the spent cost before two steps are done', () => {
    expect(renderCostForecast(view({ spentCents: 40, done: 1, forecastCents: null }))).toBe('$0.40 (1/5)');
  });

  it('shows the spent cost, the forecast and the completed count', () => {
    expect(renderCostForecast(view())).toBe('$1.00 -> ~$2.35 (2/5)');
  });

  it('marks a forecast over the ceiling with ! in the warning color', () => {
    expect(renderCostForecast(view({ overCeiling: true }))).toBe(yellow('$1.00 -> ~$2.35! (2/5)'));
  });

  it('appends the model hint when the forecast passes the threshold', () => {
    expect(renderCostForecast(view({ suggestCheaperModel: true }))).toBe('$1.00 -> ~$2.35 (2/5) sonnet?');
  });

  it('shows only the final cost when no step is left', () => {
    expect(renderCostForecast(view({ spentCents: 480, done: 5, forecastCents: null }))).toBe('$4.80 (5/5)');
  });

  it('renders nothing for an empty list', () => {
    expect(renderCostForecast(view({ spentCents: 0, done: 0, total: 0, forecastCents: null }))).toBeNull();
  });
});
