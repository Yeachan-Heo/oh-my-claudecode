import { resolve } from 'node:path';
import { parseSinceSpec } from '../../features/session-history-search/index.js';
import { collectUsage, projectOf } from '../../features/usage-report/collect.js';
import { fieldsOf, renderReport, reportOf, reportPricesOf, type ReportField } from '../../features/usage-report/report.js';
import type { PriceTable } from '../../../scripts/lib/usage-ledger.mjs';

export interface UsageReportOptions {
  /** The window: a duration (7d, 24h) or an absolute date. */
  since: string;
  /** The fields to group by, comma-separated. */
  by: string;
  /** A directory: only the project it belongs to is counted. */
  project?: string;
  json?: boolean;
}

function fail(message: string): number {
  console.error(`omc usage: ${message}`);
  return 2;
}

// Prints the token usage of the window, grouped by --by, with the cost at list prices (see renderReport), or the JSON report.
// Warnings of the reading go to stderr. Returns the exit code: 0, or 2 for a bad --since, --by or OMC_PRICING_FILE.
export async function usageReportCommand(options: UsageReportOptions): Promise<number> {
  const sinceMs = parseSinceSpec(options.since);
  if (sinceMs === undefined) return fail(`Invalid --since: ${options.since}`);

  let by: ReportField[];
  let prices: PriceTable;
  try {
    by = fieldsOf(options.by);
    prices = reportPricesOf(process.env.OMC_PRICING_FILE || undefined);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  const collection = await collectUsage({ sinceMs });
  for (const warning of collection.warnings) console.error(warning);
  const report = reportOf(collection, {
    sinceMs,
    by,
    project: options.project === undefined ? null : projectOf(resolve(options.project)),
    prices,
  });
  console.log(options.json ? JSON.stringify(report, null, 2) : renderReport(report));
  return 0;
}
