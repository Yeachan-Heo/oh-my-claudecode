/**
 * `omc phone prompt`: one prompt to a Claude Code session, and the answer to it. It uses the three coordinator calls that
 * the coordinator's own tools use: registerSession, sendPrompt and waitTurn. The prompt is read from a file and never
 * comes from the command line, so it stays out of the process list. Every outcome a caller can act on is a state of the
 * reply; only a failure nobody expected is thrown.
 */
import { readFileSync } from 'node:fs';
import { CoordinatorError } from '../coordinator/envelope.js';
import { registerSession, sendPrompt, waitTurn } from '../coordinator/turns.js';

/** The longest wait of one call, in milliseconds. A caller waits again for a turn that is still working. */
export const PROMPT_MAX_WAIT_MS = 900_000;
/** The wait when none is given: the longest one. */
export const PROMPT_DEFAULT_WAIT_MS = PROMPT_MAX_WAIT_MS;

/**
 * done: the turn ended, and text holds its answer. working: the wait ran out and the turn still runs; its turn is the one
 * to wait for again. blocked: the session waits for an answer at the computer. lost: the turn was lost or the wait failed.
 * failed: the session was not registered or the prompt was not sent, for example because the session is busy.
 */
export type PromptState = 'done' | 'working' | 'blocked' | 'lost' | 'failed';

export interface PromptReply {
  state: PromptState;
  /** The turn: the one the prompt started, or the completed one when done; null when no turn started. */
  turn: string | null;
  /** The answer of a done turn; empty in every other state. */
  text: string;
}

export interface PromptRequest {
  /** The full session id of the session. */
  session: string;
  /** Path of the file with the prompt. Given for a new prompt, instead of turn. */
  bodyFile?: string;
  /** The turn an earlier reply named as working, to wait for it again. Given instead of bodyFile. */
  turn?: string;
  /** How long to wait for the turn, in milliseconds. */
  waitMs?: number;
}

/** Sends the prompt of the file, or waits for an earlier turn, and reports the state of the turn. Throws on bad input. */
export async function promptSession(request: PromptRequest, env: NodeJS.ProcessEnv = process.env): Promise<PromptReply> {
  const waitMs = request.waitMs ?? PROMPT_DEFAULT_WAIT_MS;
  if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > PROMPT_MAX_WAIT_MS) {
    throw new RangeError(`the wait must be 1 to ${PROMPT_MAX_WAIT_MS} milliseconds`);
  }
  if (request.bodyFile !== undefined && request.turn === undefined) {
    return sendAndWait(request.session, readFileSync(request.bodyFile, 'utf8'), waitMs, env);
  }
  if (request.bodyFile === undefined && request.turn !== undefined) {
    return waitFor(request.session, turnOf(request.turn), waitMs, env);
  }
  throw new RangeError('give a body file or a turn, not both');
}

async function sendAndWait(session: string, prompt: string, waitMs: number, env: NodeJS.ProcessEnv): Promise<PromptReply> {
  let afterSeq: number;
  try {
    registerSession({ session_id: session }, env);
    const sent = sendPrompt({ session, prompt }, env);
    if (typeof sent.after_seq !== 'number') throw new Error('the coordinator gave no turn for the prompt');
    afterSeq = sent.after_seq;
  } catch (error) {
    if (error instanceof CoordinatorError) return { state: 'failed', turn: null, text: '' };
    throw error;
  }
  return waitFor(session, afterSeq, waitMs, env);
}

/** Waits for the first turn completed after afterSeq, and maps what the wait returns to a state. */
async function waitFor(session: string, afterSeq: number, waitMs: number, env: NodeJS.ProcessEnv): Promise<PromptReply> {
  const turn = String(afterSeq);
  let waited: Record<string, unknown>;
  try {
    waited = await waitTurn({ session }, env, afterSeq, waitMs);
  } catch (error) {
    if (error instanceof CoordinatorError) return { state: 'lost', turn, text: '' };
    throw error;
  }
  if (waited.completed === true) {
    const text = typeof waited.last_assistant_message === 'string' ? waited.last_assistant_message : '';
    return { state: 'done', turn: String(waited.turn_id), text };
  }
  if (waited.blocked === true) return { state: 'blocked', turn, text: '' };
  if (waited.timed_out === true) return { state: 'working', turn, text: '' };
  return { state: 'lost', turn, text: '' };
}

/** A turn is the number of the log position an earlier reply named. */
function turnOf(value: string): number {
  if (!/^[0-9]+$/.test(value)) throw new RangeError('the turn is the whole number of an earlier reply');
  return Number(value);
}
