// One primary instruction for the Stop hooks. With OMC_STOP_PRIMARY=1 the Stop hooks in PRIMARY_ORDER run through the
// dispatcher (scripts/stop-dispatch.mjs). Each hook answers continue at once when it is started by the host, and the
// dispatcher starts it again with OMC_STOP_DISPATCH_CHILD=1 and combines the answers. The rule (one instruction per
// turn, chosen by a fixed priority of the candidate sources, the rest kept as deferred) is taken from the loopx RFC
// docs/architecture/rfcs/ledger/typescript-control-plane-migration-v0/2026-10-27-primary-action-instruction-selection.md
// (Apache-2.0). Only the selection rule is carried over.

import { Buffer } from 'node:buffer';

export const STOP_PRIMARY_ENV = 'OMC_STOP_PRIMARY';
export const STOP_DISPATCH_CHILD_ENV = 'OMC_STOP_DISPATCH_CHILD';

/** Priority of the Stop sources, highest first. Each name is the script file name without `.mjs`. */
export const PRIMARY_ORDER = Object.freeze([
  'context-guard-stop',
  'budget-guard',
  'workflow-drift-guard',
  'persistent-mode',
  'code-simplifier',
]);

const DEFERRED_LINE_MAX_BYTES = 200;

export function isStopPrimaryEnabled(env = process.env) {
  return env[STOP_PRIMARY_ENV] === '1';
}

/**
 * First line of every Stop hook. With the switch on and no dispatcher above the hook, the hook prints continue and
 * returns true so that the caller stops; the dispatcher then runs the hook again as its child. Returns false otherwise.
 */
export function yieldToDispatcher(env = process.env) {
  if (!isStopPrimaryEnabled(env) || env[STOP_DISPATCH_CHILD_ENV] === '1') return false;
  console.log(JSON.stringify({ continue: true }));
  return true;
}

/** The deferred line for the sources that lost the choice, cut to 200 bytes without splitting a character. */
export function deferredLine(sources) {
  const line = `Deferred: ${sources.join(', ')}`;
  if (Buffer.byteLength(line) <= DEFERRED_LINE_MAX_BYTES) return line;
  return Buffer.from(line).subarray(0, DEFERRED_LINE_MAX_BYTES).toString('utf8').replace(/\uFFFD$/u, '');
}

/**
 * Combines the answers of the sources. `results` is ordered by PRIMARY_ORDER; each item is `{ source, status, output }`
 * where `output` is the parsed JSON of the hook or null. A source that stops the agent (`continue: false`, with or without
 * a stopReason, such as a workflow that failed its integrity check) wins over the blocks and is passed through as it is,
 * so the agent does not go on; the first such source in PRIMARY_ORDER is the one. One block is passed through with the
 * joined system messages of all sources. Several blocks give the block of the highest-priority source with the deferred
 * line. System messages of all sources are joined.
 */
export function combineStopOutputs(results) {
  const stop = results.find((result) => result.output?.continue === false);
  if (stop) return stop.output;
  const blocks = results.filter((result) => result.output?.decision === 'block');
  const systemMessages = results
    .map((result) => result.output?.systemMessage)
    .filter((message) => typeof message === 'string' && message.length > 0);
  if (blocks.length === 1) {
    return systemMessages.length > 0
      ? { ...blocks[0].output, systemMessage: systemMessages.join('\n') }
      : blocks[0].output;
  }
  if (blocks.length === 0) {
    return systemMessages.length > 0
      ? { continue: true, systemMessage: systemMessages.join('\n') }
      : { continue: true };
  }
  const [winner, ...deferred] = blocks;
  const winnerReason = typeof winner.output.reason === 'string' ? winner.output.reason : '';
  const reason = [winnerReason, deferredLine(deferred.map((block) => block.source))].join('\n');
  // The winner's own fields stay, such as hookSpecificOutput, which can carry an instruction without a reason.
  return systemMessages.length > 0
    ? { ...winner.output, reason, systemMessage: systemMessages.join('\n') }
    : { ...winner.output, reason };
}
