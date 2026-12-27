// The one-line pointer to the report_stuck tool (src/tools/stuck-tools.ts). It is added to a failure-series final state and to a
// loop-guard refusal only while OMC_REPORT_STUCK=1; with the switch off the hooks output nothing extra. With OMC_DISABLE_TOOLS
// naming stuck-report the tool is hidden from ListTools, so the pointer is left out too.

import process from 'node:process';
import { parseDisabledGroups } from './tool-groups.mjs';

export const REPORT_STUCK_LINE = 'If you are stuck, call report_stuck with a category.';

/** The pointer line when OMC_REPORT_STUCK is 1 and the tool is not disabled, else ''. */
export function reportStuckHint(env = process.env) {
  if (String(env.OMC_REPORT_STUCK ?? '').trim() !== '1') return '';
  return parseDisabledGroups(env.OMC_DISABLE_TOOLS ?? '').has('stuck-report') ? '' : REPORT_STUCK_LINE;
}
