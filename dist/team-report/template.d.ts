/**
 * Markdown report built from the stored counts. No model runs here; a summary
 * written by `summarize` is only placed above the counts.
 */
import type { TeamReportData } from './aggregate.js';
export declare function renderTeamReport(id: number | undefined, data: TeamReportData, summary?: string | null): string;
