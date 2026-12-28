/**
 * Pure decision report for `omc whats-new`: which switches are offered for a decision and
 * which are blocked by a missing requirement. An entry answered `on` or `off` is not listed;
 * `later` keeps it on offer.
 */
import type { WhatsNewReport, WhatsNewReportInput, WhatsNewRequirement } from './types.js';
export declare function buildWhatsNewReport(input: WhatsNewReportInput): WhatsNewReport;
/** Whether a requirement holds on this machine. Only presence is checked; no secret is read out. */
export declare function defaultRequirementMet(requirement: WhatsNewRequirement): boolean;
