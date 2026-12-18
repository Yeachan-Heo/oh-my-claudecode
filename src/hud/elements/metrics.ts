/**
 * report_metric charts for the HUD. One line per chart: "title: label bar value, label bar value, +K", where the bar is at most
 * four characters long, scaled to the largest value of the chart, and +K counts the rows that do not fit the width.
 */
import { stringWidth } from '../../utils/string-width.js';
import type { MetricChart } from '../types.js';

const BAR_MAX = 4;
const BAR_CHARACTER = '█';

function rowText(row: { label: string; value: number }, scale: number): string {
  const bar = scale > 0 ? BAR_CHARACTER.repeat(Math.round((BAR_MAX * row.value) / scale)) : '';
  return [row.label, bar, String(row.value)].filter((part) => part !== '').join(' ');
}

function chartLine(chart: MetricChart, width: number): string {
  const scale = Math.max(0, ...chart.rows.map((row) => row.value));
  const parts = chart.rows.map((row) => rowText(row, scale));
  let line = `${chart.title}:`;
  let shown = 0;
  for (const part of parts) {
    const candidate = `${line}${shown > 0 ? ',' : ''} ${part}`;
    const hidden = parts.length - shown - 1;
    const withSuffix = hidden > 0 ? `${candidate}, +${hidden}` : candidate;
    // The first row is always shown; a row after it is kept only while the line still fits.
    if (shown > 0 && stringWidth(withSuffix) > width) break;
    line = candidate;
    shown += 1;
  }
  const hidden = parts.length - shown;
  return hidden > 0 ? `${line}, +${hidden}` : line;
}

/** The lines of the charts, one per chart, each fitted to `width` columns when a width is given (0 or absent: no fit). */
export function renderMetrics(charts: MetricChart[], width?: number): string[] {
  const limit = width && width > 0 ? width : Number.POSITIVE_INFINITY;
  return charts.map((chart) => chartLine(chart, limit));
}
