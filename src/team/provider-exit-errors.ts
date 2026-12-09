import type { CliAgentType } from './model-contract.js';

const PANE_CAPTURE_MAX = 16_384;
const PANE_READ_TIMEOUT_MS = 2_000;

// Known errors a provider prints as its final `Error:` line when it exits at startup. Only the fixed code
// is reported, never the pane text, so a credential or path in the provider's message cannot reach the
// leader output.
const PROVIDER_EXIT_ERRORS: Partial<Record<CliAgentType, ReadonlyArray<readonly [RegExp, string]>>> = {
  grok: [
    [/^Error: Not signed in\b/, 'grok_not_signed_in'],
    [/^Error: Couldn't create session:.*\bCannot use this model\b/, 'grok_model_unavailable'],
  ],
};

/**
 * Fixed code for the known error a provider that exited at startup left on its pane. Every supervised
 * launch types a start command naming its attempt's directory (`launch-attempts/<id>/bootstrap.json` on
 * POSIX, `launch-attempts\<id>\launch.cmd` on native Windows), so only output after the last line naming
 * this attempt id is read, and only its last `Error:` line is classified: an error of an earlier command
 * or attempt, an earlier mention of the same words, or a later different error yields no code.
 */
export function providerExitErrorFromPane(
  agentType: CliAgentType,
  attemptId: string,
  captured: string,
): string | undefined {
  const patterns = PROVIDER_EXIT_ERRORS[agentType];
  if (!patterns || !attemptId) return undefined;
  const lines = captured.slice(-PANE_CAPTURE_MAX).split(/\r?\n/);
  let launchLine = -1;
  for (let index = lines.length - 1; index >= 0 && launchLine < 0; index -= 1) {
    if (lines[index]!.includes(attemptId)) launchLine = index;
    // A pane read that does not join wrapped rows (cmux) can split the id across two rows.
    else if (`${lines[index]}${lines[index + 1] ?? ''}`.includes(attemptId)) launchLine = index + 1;
  }
  if (launchLine < 0) return undefined;
  const lastError = lines
    .slice(launchLine + 1)
    .map(line => line.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').trim())
    .filter(line => line.startsWith('Error:'))
    .pop();
  if (!lastError) return undefined;
  return patterns.find(([pattern]) => pattern.test(lastError))?.[1];
}

/**
 * Read the pane of a provider that exited and classify it. Only providers with known errors are read,
 * and the read is bounded: it is a diagnosis, and a capture that never answers (cmux has no timeout of
 * its own) must not hold up the cleanup that follows.
 */
export async function readProviderExitError(
  agentType: CliAgentType,
  attemptId: string,
  capture: () => Promise<string>,
  timeoutMs = PANE_READ_TIMEOUT_MS,
): Promise<string | undefined> {
  if (!PROVIDER_EXIT_ERRORS[agentType]) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<string>(resolve => {
    timer = setTimeout(() => resolve(''), timeoutMs);
    timer.unref?.();
  });
  try {
    const captured = await Promise.race([capture().catch(() => ''), timedOut]);
    return providerExitErrorFromPane(agentType, attemptId, captured);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
