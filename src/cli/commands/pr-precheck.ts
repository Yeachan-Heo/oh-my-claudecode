/**
 * `omc pr-precheck <pr> [--repo owner/repo] [--json]`: the authority-surface assessment of a pull request, read through gh.
 * Exit codes: 0 allow_triage, 3 manual_required, 2 the precheck could not run.
 */

import { renderPrecheck, runPrSafetyPrecheck } from '../../../scripts/lib/pr-safety-precheck.mjs';

export interface PrPrecheckOptions {
  pr: string;
  repo?: string;
  json?: boolean;
}

// The reference and the repository reach gh as arguments, so a value that gh would read as a flag is refused here.
const PR_REFERENCE = /^(?:\d+|https:\/\/\S+|[A-Za-z0-9_][\w.-]*\/[A-Za-z0-9_][\w.-]*#\d+)$/;
const REPOSITORY = /^[A-Za-z0-9_][\w.-]*\/[A-Za-z0-9_][\w.-]*$/;

export async function prPrecheckCommand(options: PrPrecheckOptions): Promise<number> {
  if (!PR_REFERENCE.test(options.pr)) {
    console.error(`Not a pull request reference: ${options.pr.slice(0, 200)}. Use a number, a URL or owner/repo#number.`);
    return 2;
  }
  if (options.repo !== undefined && !REPOSITORY.test(options.repo)) {
    console.error(`Not a repository: ${options.repo.slice(0, 200)}. Use owner/repo.`);
    return 2;
  }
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
