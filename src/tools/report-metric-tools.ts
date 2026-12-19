/**
 * MCP tool `report_metric`: a chart of this agent's progress for the HUD. Registered only when OMC_REPORT_METRIC=1, in the
 * standalone registry (tool-registry.ts), in the in-process server (omc-tools-server.ts) and in the public aggregate
 * `allCustomTools` (index.ts), which `omc capabilities` reads.
 * The tool checks the shape of the call and confirms it without echoing the chart; the PostToolUse hook
 * (scripts/post-tool-verifier.mjs, recordReportMetric in scripts/lib/report-metric.mjs) saves the chart, using the same check.
 */

import { z } from 'zod';
import { checkChart } from '../../scripts/lib/report-metric.mjs';

const reportMetricSchema = {
  title: z.string().min(1).max(80).describe('Chart title'),
  rows: z.array(z.object({
    label: z.string().min(1).max(32),
    value: z.number().finite().nonnegative(),
  })).min(1).max(8).describe('Up to 8 rows: a label and a non-negative value each'),
};

export const reportMetricTool = {
  name: 'report_metric',
  description: 'Show a chart of your progress to the user in the HUD: a title and up to 8 rows, each a label and a non-negative value. The chart is not returned to you.',
  schema: reportMetricSchema,
  handler: async (args: unknown) => {
    const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
    if (!checkChart(args ?? {})) {
      return fail('title: 1-80 characters. rows: 1-8 rows, each with a label of 1-32 characters and a finite value of 0 or more.');
    }
    const rows = (args as { rows: unknown[] }).rows.length;
    return { content: [{ type: 'text' as const, text: `Chart accepted: ${rows} row(s).` }] };
  },
};
