/**
 * The report_stuck pointer line (scripts/lib/report-stuck-hint.mjs) follows the same switches as the tool: it is shown only with
 * OMC_REPORT_STUCK=1, and not when OMC_DISABLE_TOOLS names stuck-report, because the tool is then hidden from ListTools.
 */
import { describe, expect, it } from 'vitest';
import { REPORT_STUCK_LINE, reportStuckHint } from '../../scripts/lib/report-stuck-hint.mjs';

describe('reportStuckHint', () => {
  it('is the pointer line with OMC_REPORT_STUCK=1', () => {
    expect(reportStuckHint({ OMC_REPORT_STUCK: '1' })).toBe(REPORT_STUCK_LINE);
  });

  it('is empty without OMC_REPORT_STUCK=1', () => {
    expect(reportStuckHint({})).toBe('');
    expect(reportStuckHint({ OMC_REPORT_STUCK: '' })).toBe('');
  });

  it('is empty when OMC_DISABLE_TOOLS names stuck-report, because the tool is hidden', () => {
    expect(reportStuckHint({ OMC_REPORT_STUCK: '1', OMC_DISABLE_TOOLS: 'stuck-report' })).toBe('');
    expect(reportStuckHint({ OMC_REPORT_STUCK: '1', OMC_DISABLE_TOOLS: 'repo-map, Stuck-Report' })).toBe('');
  });

  it('is the pointer line when OMC_DISABLE_TOOLS names other groups only', () => {
    expect(reportStuckHint({ OMC_REPORT_STUCK: '1', OMC_DISABLE_TOOLS: 'repo-map' })).toBe(REPORT_STUCK_LINE);
  });
});
