// End gates of the Stop hook. Each gate returns nothing (no effect) or a Stop output: a block, or a release that carries
// a system message. The finalize gate blocks a completion claim while the finalize receipts for HEAD are missing.
// Counters live per session and HEAD in state/sessions/<id>/finalize-gate.json; the reason set of the last block
// decides whether a stop_hook_active re-entry may block again (it blocks only when the missing set changed).
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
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

/**
 * The gate for one Stop. Returns null (nothing to say), a block `{ decision: "block", reason }`, or a release with a
 * system message. `reentry` is true when the host set stop_hook_active.
 */
export function evaluateEndGates({ directory, omcRoot, sessionId, data, reentry = false, ultragoalActive = false }) {
  const message = typeof data?.last_assistant_message === 'string' ? data.last_assistant_message : '';
  if (sessionId && SESSION_ID_RE.test(sessionId) && disciplineOn()) {
    try {
      const block = disciplineStopBlock(join(sessionDir(omcRoot, sessionId), DISCIPLINE_STATE_FILE), message);
      if (block) return block;
    } catch { /* the discipline gate never breaks the stop */ }
  }
  if (process.env.OMC_FINALIZE !== '1' || !sessionId || !SESSION_ID_RE.test(sessionId)) return null;
  const marker = join(sessionDir(omcRoot, sessionId), 'finalize-required.json');
  if (!existsSync(marker) && !ultragoalActive) return null;
  if (!claimsCompletion(message)) return null;

  const config = readProjectFinalizeSection(directory);
  const verdict = evaluateFinalizeFromReceipts(directory, { omcRoot, config });
  if (verdict.verdict === 'NOT_CONFIGURED') {
    return release('[OMC] finalize: no finalize commands are configured, so completion is not checked. Run `omc finalize init`.');
  }
  if (verdict.verdict !== 'BLOCKED') return null;

  const head = gitHead(directory);
  const gateFile = join(sessionDir(omcRoot, sessionId), 'finalize-gate.json');
  const stored = readJson(gateFile);
  const counter = stored && stored.head === head ? stored : { head, blocks: 0, lastSet: null };
  const setKey = createHash('sha256').update([...verdict.reasons].sort().join('\n')).digest('hex');
  if (reentry && counter.lastSet === setKey) {
    return release('[OMC] finalize: the same receipts are still missing; the gate releases this stop.');
  }
  if (counter.blocks >= MAX_BLOCKS_PER_HEAD) {
    return release(`[OMC] finalize: ${MAX_BLOCKS_PER_HEAD} blocks for this commit; the gate releases the stop. Run \`omc finalize check\`.`);
  }
  writeFileSync(gateFile, `${JSON.stringify({ head, blocks: counter.blocks + 1, lastSet: setKey }, null, 2)}\n`);
  return {
    decision: 'block',
    reason: boundReason(`[OMC FINALIZE] Completion is not verified for HEAD: ${verdict.reasons.join('; ')}. Run \`omc finalize run\`, then \`omc finalize check\`.`),
  };
}
