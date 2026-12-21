/**
 * `omc pr-precheck <pr> [--repo owner/repo] [--json]`: the authority-surface assessment of a pull request, read through gh.
 * Exit codes: 0 allow_triage, 3 manual_required, 2 the precheck could not run.
 */

import { renderPrecheck, runPrSafetyPrecheck } from '../../../scripts/pr-safety-precheck.mjs';

export interface PrPrecheckOptions {
  pr: string;
  repo?: string;
  json?: boolean;
}

export async function prPrecheckCommand(options: PrPrecheckOptions): Promise<number> {
  let result;
  try {
    result = await runPrSafetyPrecheck({ pr: options.pr, repo: options.repo });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  console.log(options.json ? JSON.stringify(result, null, 2) : renderPrecheck(result));
  return result.decision === 'manual_required' ? 3 : 0;
}
