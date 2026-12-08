import type { CliAgentType } from './model-contract.js';

const PANE_CAPTURE_MAX = 16_384;
const PANE_READ_TIMEOUT_MS = 2_000;
// Every supervised launch types its start command, which names the attempt descriptor, into the pane:
// output above the last such line belongs to an earlier command, not to this provider.
const LAUNCH_COMMAND_MARKER = 'OMC_WORKER_LAUNCH_SPEC_FILE=';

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
 * Fixed code for the known error a provider that exited at startup left on its pane. Only output after
 * the last launch command is read, and only its last `Error:` line is classified, so an error of an
 * earlier command, an earlier mention of the same words, or a later different error yields no code.
 */
export function providerExitErrorFromPane(
  agentType: CliAgentType,
  captured: string,
): string | undefined {
  const patterns = PROVIDER_EXIT_ERRORS[agentType];
  if (!patterns) return undefined;
  const lines = captured.slice(-PANE_CAPTURE_MAX).split(/\r?\n/);
  let launchLine = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index]!.includes(LAUNCH_COMMAND_MARKER)) {
      launchLine = index;
      break;
    }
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
    return providerExitErrorFromPane(agentType, captured);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
