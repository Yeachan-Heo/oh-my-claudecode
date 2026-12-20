// The one-line pointer to the report_stuck tool (src/tools/stuck-tools.ts). It is added to a failure-series final state and to a
// loop-guard refusal only while OMC_REPORT_STUCK=1; with the switch off the hooks output nothing extra.

import process from 'node:process';

export const REPORT_STUCK_LINE = 'If you are stuck, call report_stuck with a category.';

/** The pointer line when OMC_REPORT_STUCK is 1, else ''. */
export function reportStuckHint(env = process.env) {
  return String(env.OMC_REPORT_STUCK ?? '').trim() === '1' ? REPORT_STUCK_LINE : '';
}
