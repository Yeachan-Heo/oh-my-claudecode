// End gates of the Stop hook. Each gate returns nothing (no effect) or a Stop output: a block, or a release that carries
// a system message. The discipline gate runs first; its block carries its own count() (state/sessions/<id>/discipline.json).
// The finalize gate blocks a completion claim while the finalize receipts for HEAD are missing.
// The gate blocks at most MAX_BLOCKS_PER_HEAD times per session and HEAD, counted in state/sessions/<id>/finalize-gate.json.
// A config that cannot be read blocks the same way, with its parse error. A block's count() writes its counter, and the caller
// calls it only when the block goes out. An ultragoal Stop whose block carries the finalize reason does not call the finalize
// count(), but does call the discipline count(). A re-entrant Stop (stop_hook_active) is never blocked by the finalize gate:
// it releases with a message. The discipline gate may block a re-entrant Stop; its counter bounds that block like any other.
// A discipline block carries its fallback: the finalize verdict as it is without discipline. settleEndGate spends the discipline
// counter when the block goes out; when the counter is not written, the Stop takes the fallback with DISCIPLINE_UNWRITTEN_MESSAGE.
import { Buffer } from 'node:buffer';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { claimsCompletion } from './completion-claim.mjs';
import { DISCIPLINE_STATE_FILE, disciplineOn, disciplineStopBlock } from './discipline.mjs';
import { gitHead } from './finalize-receipts.mjs';
import { evaluateFinalizeFromReceipts } from './finalize-verdict.mjs';
import { readProjectFinalizeSection } from './finalize-config.mjs';

const MAX_BLOCKS_PER_HEAD = 3;
const MAX_REASON_BYTES = 600;
const MAX_MESSAGE_CHARS = 2000;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function sessionDir(omcRoot, sessionId) {
  return join(omcRoot, 'state', 'sessions', sessionId);
}

/** Writes the marker that arms the finalize gate for one session. The session id must be a plain identifier. */
export function requireFinalize(omcRoot, sessionId) {
  if (!SESSION_ID_RE.test(sessionId)) throw new Error('session id must be a plain identifier');
  const dir = sessionDir(omcRoot, sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'finalize-required.json'), `${JSON.stringify({ session_id: sessionId, required_at: new Date().toISOString() }, null, 2)}\n`);
}

function readJson(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function boundReason(text) {
  if (Buffer.byteLength(text, 'utf8') <= MAX_REASON_BYTES) return text;
  let cut = text;
  while (Buffer.byteLength(cut, 'utf8') > MAX_REASON_BYTES - 3) cut = cut.slice(0, -1);
  return `${cut}...`;
}

function release(systemMessage) {
  return { continue: true, suppressOutput: true, systemMessage };
}

// The claim is read from the end of the message, where the final statement of the turn is.
function messageTail(data) {
  const text = typeof data?.last_assistant_message === 'string' ? data.last_assistant_message : '';
  return text.length > MAX_MESSAGE_CHARS ? text.slice(-MAX_MESSAGE_CHARS) : text;
}

// withoutDiscipline evaluates the finalize gate alone: it is the fallback of a discipline block (see settleEndGate).
function gate({ directory, omcRoot, sessionId, data, reentry, ultragoalActive, withoutDiscipline = false }) {
  if (!withoutDiscipline && sessionId && SESSION_ID_RE.test(sessionId) && disciplineOn()) {
    let block = null;
    try {
      block = disciplineStopBlock(join(sessionDir(omcRoot, sessionId), DISCIPLINE_STATE_FILE), messageTail(data));
    } catch { /* the discipline gate never breaks the stop */ }
    if (block) {
      // The fallback is evaluated only when the block's counter is not written (see settleEndGate). A failed finalize evaluation
      // then leaves no fallback: the discipline block stands alone.
      const fallback = () => {
        try {
          return gate({ directory, omcRoot, sessionId, data, reentry, ultragoalActive, withoutDiscipline: true });
        } catch {
          return null;
        }
      };
      return { ...block, fallback };
    }
  }
  if (process.env.OMC_FINALIZE !== '1' || !sessionId || !SESSION_ID_RE.test(sessionId)) return null;
  const dir = sessionDir(omcRoot, sessionId);
  if (!existsSync(join(dir, 'finalize-required.json')) && !ultragoalActive) return null;
  const message = messageTail(data);
  // Questions are read clause by clause inside claimsCompletion: a question at the end does not switch the gate off for the message.
  if (!claimsCompletion(message, { finalize: true })) return null;

  // A config that cannot be read is a BLOCKED verdict with its parse error: it is a block, counted with the other finalize blocks.
  let config = null;
  let configError = null;
  try {
    config = readProjectFinalizeSection(directory);
  } catch (error) {
    configError = error instanceof Error ? error.message : String(error);
  }
  const verdict = configError === null
    ? evaluateFinalizeFromReceipts(directory, { omcRoot, config })
    : { verdict: 'BLOCKED', reasons: [configError] };
  if (configError === null && verdict.verdict === 'NOT_CONFIGURED') {
    return release('[OMC] finalize: no finalize commands are configured, so completion is not checked. Run `omc finalize init`.');
  }
  if (configError === null && verdict.verdict === 'OWNER_CONFIRMATION_REQUIRED') {
    // The owner decides this, not the agent: the stop is released with the reasons, so the owner sees the decision that is due.
    return release(boundReason(`[OMC] finalize: ${verdict.reasons.join('; ')}. Completion is not verified until the owner decides.`));
  }
  if (verdict.verdict !== 'BLOCKED') return null;
  if (reentry) {
    return release('[OMC] finalize: this stop follows a finalize block and is released. Run `omc finalize check`.');
  }

  const head = gitHead(directory);
  const gateFile = join(dir, 'finalize-gate.json');
  const stored = readJson(gateFile);
  const blocks = stored && stored.head === head ? stored.blocks : 0;
  if (blocks >= MAX_BLOCKS_PER_HEAD) {
    return release(`[OMC] finalize: ${MAX_BLOCKS_PER_HEAD} blocks for this commit; the gate releases the stop. Run \`omc finalize check\`.`);
  }
  const reason = configError === null
    ? `[OMC FINALIZE] Completion is not verified for HEAD: ${verdict.reasons.join('; ')}. Run \`omc finalize run\`, then \`omc finalize check\`.`
    : `[OMC FINALIZE] ${configError}. Completion is not checked until the file is fixed.`;
  return {
    decision: 'block',
    reason: boundReason(reason),
    count: () => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(gateFile, `${JSON.stringify({ head, blocks: blocks + 1 }, null, 2)}\n`);
    },
  };
}

/** The system message of a Stop whose discipline counter cannot be written: no discipline block goes out on this Stop. */
export const DISCIPLINE_UNWRITTEN_MESSAGE = '[OMC DISCIPLINE] The discipline counter (state/sessions/<id>/discipline.json) cannot be written, so no discipline block goes out on this Stop.';

/**
 * Spends the counter of the gate's block that is about to go out, and returns what goes out: null, a release, or a block.
 * A discipline block goes out only when its counter is written. When it is not, the Stop takes the block's fallback (the finalize
 * verdict without discipline) with DISCIPLINE_UNWRITTEN_MESSAGE attached. When the fallback's own counter is not written either,
 * the Stop is released with DISCIPLINE_UNWRITTEN_MESSAGE.
 */
export function settleEndGate(result) {
  if (result?.decision !== 'block') return result ?? null;
  const written = result.count();
  if (!result.discipline || written === true) return result;
  let fallback;
  try {
    fallback = settleEndGate(result.fallback?.() ?? null);
  } catch {
    return release(DISCIPLINE_UNWRITTEN_MESSAGE);
  }
  if (fallback?.decision === 'block') return { decision: 'block', reason: fallback.reason, systemMessage: DISCIPLINE_UNWRITTEN_MESSAGE };
  return { continue: true, suppressOutput: true, systemMessage: [fallback?.systemMessage, DISCIPLINE_UNWRITTEN_MESSAGE].filter(Boolean).join('\n') };
}

/** The Stop output of a block that goes out: its reason, and its system message when the discipline counter was not written. */
export function settledBlockOutput(settled) {
  return { decision: 'block', reason: settled.reason, ...(settled.systemMessage ? { systemMessage: settled.systemMessage } : {}) };
}

/**
 * The gate for one Stop. Returns null (nothing to say), a block `{ decision: "block", reason, count }`, or a release with a
 * system message. `reentry` is true when the host set stop_hook_active. A failure inside the gate has no effect on the
 * stop: the result is null, so the caller's own output still goes out.
 */
export function evaluateEndGates(options) {
  try {
    return gate(options);
  } catch {
    return null;
  }
}
