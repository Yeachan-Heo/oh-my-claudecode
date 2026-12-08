import type { CliAgentType } from './model-contract.js';

const PANE_CAPTURE_MAX = 16_384;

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
 * Fixed code for the known error a provider that exited at startup left on its pane. Only the last
 * `Error:` line is classified, so an earlier mention of the same words (or a later, different error)
 * does not produce a code.
 */
export function providerExitErrorFromPane(
  agentType: CliAgentType,
  captured: string,
): string | undefined {
  const patterns = PROVIDER_EXIT_ERRORS[agentType];
  if (!patterns) return undefined;
  const lastError = captured
    .slice(-PANE_CAPTURE_MAX)
    .split(/\r?\n/)
    .map(line => line.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').trim())
    .filter(line => line.startsWith('Error:'))
    .pop();
  if (!lastError) return undefined;
  return patterns.find(([pattern]) => pattern.test(lastError))?.[1];
}
