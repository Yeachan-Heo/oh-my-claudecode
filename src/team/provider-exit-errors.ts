import type { CliAgentType } from './model-contract.js';
import { isBuiltinAgentType, type BuiltinAgentType } from './providers.js';

const PANE_CAPTURE_MAX = 16_384;
const PANE_READ_TIMEOUT_MS = 2_000;
const MAX_WRAPPED_ROWS = 3;
// Rows a launch id may span when an unjoined read splits it: a 36-character id fits in 8 rows down to 6 columns.
const MAX_ID_ROWS = 8;

// Known errors a provider prints as its final `Error:` line when it exits at startup. Only the fixed code
// is reported, never the pane text, so a credential or path in the provider's message cannot reach the
// leader output.
const PROVIDER_EXIT_ERRORS: Partial<Record<BuiltinAgentType, ReadonlyArray<readonly [RegExp, string]>>> = {
  grok: [
    [/^Error: Not signed in\b/, 'grok_not_signed_in'],
    [/^Error: Couldn't create session:.*\bCannot use this model\b/, 'grok_model_unavailable'],
  ],
};

/**
 * Fixed code for the known error a provider that exited at startup left on its pane. Every supervised
 * launch types a start command naming its attempt's directory (`launch-attempts/<id>/bootstrap.json` on
 * POSIX, `launch-attempts\<id>\launch.cmd` on native Windows), so only output after the last line naming
 * this attempt id is read, and only its last `Error:` message (with its wrapped rows) is classified: an
 * error of an earlier command or attempt, an earlier mention of the same words, or a later different error
 * yields no code.
 */
export function providerExitErrorFromPane(
  agentType: CliAgentType,
  attemptId: string,
  captured: string,
): string | undefined {
  const patterns = isBuiltinAgentType(agentType) ? PROVIDER_EXIT_ERRORS[agentType] : undefined;
  if (!patterns || !attemptId) return undefined;
  const lines = captured.slice(-PANE_CAPTURE_MAX).split(/\r?\n/);
  // A pane read that does not join wrapped rows (cmux) can split the id across several rows of a narrow
  // pane, so the rows from each start row are rejoined tightly (the wrap falls mid-token). Scanning from
  // the bottom finds the most recent launch; the launch line is the last row holding part of the id.
  let launchLine = -1;
  for (let index = lines.length - 1; index >= 0 && launchLine < 0; index -= 1) {
    let joined = '';
    for (let end = index; end < lines.length && end < index + MAX_ID_ROWS; end += 1) {
      joined += lines[end];
      if (joined.includes(attemptId)) {
        launchLine = end;
        break;
      }
    }
  }
  if (launchLine < 0) return undefined;
  const rows = lines.slice(launchLine + 1).map(line => line.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' '));
  const errorRow = rows.findLastIndex(row => row.trim().startsWith('Error:'));
  if (errorRow < 0) return undefined;
  // A pane read that does not join wrapped rows (cmux) can split the error message across rows. Up to a few
  // following rows are rejoined, stopping at a blank row, a new error, or a prompt. The wrap point may fall
  // inside a word or at a space a capture trimmed, so both a tight and a spaced join are matched, and an
  // untrimmed join for a capture that kept the space at the wrap (which may mix both kinds of wrap point).
  let end = errorRow + 1;
  while (end < rows.length && end <= errorRow + MAX_WRAPPED_ROWS && /^(?!\s*(Error:|[$#>%]|[A-Za-z]:\\[^>]*>))\s*\S/.test(rows[end]!)) end += 1;
  const message = rows.slice(errorRow, end);
  const candidates = [
    message.join('').trim(),
    message.map(row => row.trimEnd()).join('').trim(),
    message.map(row => row.trim()).join(' '),
  ];
  return patterns.find(([pattern]) => candidates.some(candidate => pattern.test(candidate)))?.[1];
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
  if (!isBuiltinAgentType(agentType) || !PROVIDER_EXIT_ERRORS[agentType]) return undefined;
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
