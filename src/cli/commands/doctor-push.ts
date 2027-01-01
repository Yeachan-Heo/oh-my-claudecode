/**
 * `omc doctor push [--pr] [--json]`: checks before work starts whether this project's branch can be pushed and, with --pr,
 * whether gh can open a pull request. It pushes nothing (see scripts/lib/push-check.mjs). The output never carries the text
 * of git, so --json is safe to show.
 */

import { checkPush, pushCheckWarnings, type PushCheckResult } from '../../../scripts/lib/push-check.mjs';

// The whole check, git and gh together, gets this limit.
const TIMEOUT_MS = 20_000;

const SKIPPED_TEXT = 'Push check: skipped, this directory has no git repository, commit or remote to push to.';
const GH_OK_TEXT = 'Push check: gh is logged in, so a pull request can be opened.';

export interface DoctorPushResult extends PushCheckResult {
  // True only when the push works and, with --pr, gh is not failing. A skipped check is not ok.
  ok: boolean;
  messages: string[];
}

function messagesOf(check: PushCheckResult): string[] {
  const lines: string[] = [];
  if (check.push === 'ok') lines.push(`Push check: ok, git push to ${check.remote} would work.`);
  else if (check.push === 'skipped') lines.push(SKIPPED_TEXT);

  lines.push(...pushCheckWarnings(check));
  if (check.gh === 'ok') lines.push(GH_OK_TEXT);
  return lines;
}

/** `omc doctor push`: returns the exit code, 0 only when the check is ok. */
export async function doctorPushCommand(
  options: { pr?: boolean; json?: boolean },
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const pr = options.pr ?? false;
  const check = await checkPush({ cwd, pr, env, timeoutMs: TIMEOUT_MS });
  const ok = check.push === 'ok' && check.gh !== 'failed' && check.gh !== 'timeout';
  const messages = messagesOf(check);

  if (options.json) {
    const result: DoctorPushResult = { ...check, ok, messages };
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const line of messages) console.log(line);
  }
  return ok ? 0 : 1;
}
