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

/**
 * Sources that write a one-time marker before their block can lose (code-simplifier). The dispatcher starts them only when no
 * other source blocks or stops, so a marker is written only for a block that reaches the host. A one-time source held back does
 * not run, writes no marker, and is asked again at the next Stop. The other sources have already written their state when they
 * block, so combineStopOutputs passes the text (reason, or else hookSpecificOutput.additionalContext) of each deferred block on in
 * full, except persistent-mode under a budget stop, which gives only its team question, if any.
 */
export const ONE_TIME_SOURCES = Object.freeze(['code-simplifier']);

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

/** The text a block gives the host: its reason, or else the instruction in hookSpecificOutput.additionalContext. */
function blockText(output) {
  if (typeof output.reason === 'string' && output.reason.length > 0) return output.reason;
  const additional = output.hookSpecificOutput?.additionalContext;
  return typeof additional === 'string' ? additional : '';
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
 * a stopReason, such as a workflow that failed its integrity check) wins over the blocks, so the agent does not go on; the
 * first such source in PRIMARY_ORDER is the one. Its own system message comes first, then the system messages of the other
 * sources, one per line. One block is passed through with the joined system messages of all sources. Several blocks give the
 * block of the highest-priority source, the text of each other block in full (its reason, or else its
 * hookSpecificOutput.additionalContext), and the deferred line. A budget stop leaves out the persistent-mode reason and keeps only
 * its team question, if it has one. System messages of all sources are joined.
 *
 * A result whose output carries `teamQuestion` (persistent-mode under the dispatcher) has that field removed here, so the answer
 * never carries it; the question text is the one a budget stop keeps.
 */
export function combineStopOutputs(results) {
  let question = '';
  results = results.map((result) => {
    if (!result.output?.teamQuestion) return result;
    const { teamQuestion, ...output } = result.output;
    question = teamQuestion.text;
    return { ...result, output };
  });
  const stop = results.find((result) => result.output?.continue === false);
  if (stop) {
    const isText = (message) => typeof message === 'string' && message.length > 0;
    const others = results
      .filter((result) => result !== stop)
      .map((result) => result.output?.systemMessage)
      .filter(isText);
    if (others.length === 0) return stop.output;
    const own = [stop.output.systemMessage].filter(isText);
    return { ...stop.output, systemMessage: [...own, ...others].join('\n') };
  }
  const blocks = results.filter((result) => result.output?.decision === 'block');
  const systemMessages = results
    .map((result) => result.output?.systemMessage)
    .filter((message) => typeof message === 'string' && message.length > 0);
  // A one-time source held back by the dispatcher did not run: its name is listed as deferred like the losing blocks.
  const held = results.filter((result) => result.status === 'held').map((result) => result.source);
  if (blocks.length === 1 && held.length === 0) {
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
  // A deferred block has already written its state, so its text reaches the host with the winner's, except persistent-mode under
  // a budget stop, where only its team question goes on.
  const dropsPersistent = winner.source === 'budget-guard';
  const deferredReasons = deferred
    .map((block) => (dropsPersistent && block.source === 'persistent-mode' ? question : blockText(block.output)))
    .filter((text) => text.length > 0);
  const reason = [winnerReason, ...deferredReasons, deferredLine([...deferred.map((block) => block.source), ...held])].join('\n');
  // The winner's own fields stay, such as hookSpecificOutput, which can carry an instruction without a reason.
  return systemMessages.length > 0
    ? { ...winner.output, reason, systemMessage: systemMessages.join('\n') }
    : { ...winner.output, reason };
}
