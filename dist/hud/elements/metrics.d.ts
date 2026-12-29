import type { MetricChart } from '../types.js';
/**
 * The lines of the charts, at most `maxLines` in all. `width` (0 or absent: no fit) bounds the compact line; `full` selects
 * the full form, one title and row lines per chart.
 */
export declare function renderMetrics(charts: MetricChart[], width?: number, maxLines?: number, full?: boolean): string[];
