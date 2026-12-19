/**
 * report_metric charts for the HUD.
 * Compact form (the default presets): one line per chart, "title: label bar value, label bar value, +K", where the bar is at
 * most four characters long, scaled to the largest value of the chart, and +K counts the rows that do not fit the width.
 * Full form (`omc hud --watch` and the full preset): the title line, then one line per row with a bar of at most eight
 * characters, and +K more when the rows do not fit the line limit.
 */
import { stringWidth } from '../../utils/string-width.js';
import type { MetricChart } from '../types.js';

const COMPACT_BAR_MAX = 4;
const FULL_BAR_MAX = 8;
const BAR_CHARACTER = '█';

type Row = MetricChart['rows'][number];

// The ratio is at most 1, so a value near Number.MAX_VALUE cannot overflow the product. max is a power of two, so the result is
// the same as (max * value) / scale wherever that product does not overflow.
function barOf(value: number, scale: number, max: number): string {
  return scale > 0 ? BAR_CHARACTER.repeat(Math.round(max * (value / scale))) : '';
}

function chartLine(chart: MetricChart, width: number): string {
  const scale = Math.max(0, ...chart.rows.map((row) => row.value));
  const parts = chart.rows.map((row) => [row.label, barOf(row.value, scale, COMPACT_BAR_MAX), String(row.value)].filter((p) => p !== '').join(' '));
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

// The title, then the rows, within `room` lines. When the rows do not fit, the last line counts the rows left out.
function fullChartLines(chart: MetricChart, room: number): string[] {
  const scale = Math.max(0, ...chart.rows.map((row) => row.value));
  const rowLine = (row: Row) => `  ${[row.label, barOf(row.value, scale, FULL_BAR_MAX), String(row.value)].filter((p) => p !== '').join(' ')}`;
  const lines = [`${chart.title}:`];
  const available = room - 1;
  if (available <= 0) return lines;
  if (chart.rows.length <= available) return [...lines, ...chart.rows.map(rowLine)];
  const shown = Math.max(0, available - 1);
  return [...lines, ...chart.rows.slice(0, shown).map(rowLine), `  +${chart.rows.length - shown} more`];
}

/**
 * The lines of the charts, at most `maxLines` in all. `width` (0 or absent: no fit) bounds the compact line; `full` selects
 * the full form, one title and row lines per chart.
 */
export function renderMetrics(charts: MetricChart[], width?: number, maxLines = Number.POSITIVE_INFINITY, full = false): string[] {
  const limit = width && width > 0 ? width : Number.POSITIVE_INFINITY;
  const lines: string[] = [];
  for (const chart of charts) {
    const room = maxLines - lines.length;
    if (room <= 0) break;
    if (full) lines.push(...fullChartLines(chart, room));
    else lines.push(chartLine(chart, limit));
  }
  return lines;
}
