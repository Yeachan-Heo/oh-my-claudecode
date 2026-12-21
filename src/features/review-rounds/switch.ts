/**
 * The review rounds switch. Rounds, the rounds commands, the rounds help and the direction and baseline axes of
 * report_findings are on only when OMC_REVIEW_ROUNDS=1. Kept apart from index.ts, which imports the review findings tool.
 */
export function roundsEnabled(): boolean {
  return process.env.OMC_REVIEW_ROUNDS === '1';
}
