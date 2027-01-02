/**
 * `omc phone prompt`: one prompt to a Claude Code session, and the answer to it. It uses the three coordinator calls that
 * the coordinator's own tools use: registerSession, sendPrompt and waitTurn. The prompt is read from a file, so the command
 * does not take it on its command line. The host gets it as the last argument of its own `claude --bg --resume` command,
 * which other users of the computer may see in the process list. Every outcome a caller can act on is a state of the
 * reply; only a failure nobody expected is thrown.
 */
import { readFileSync } from 'node:fs';
import { coordinatorEnabled, isCoordinatorKey } from '../../scripts/lib/coordinator-events.mjs';
import { readHostAgents, type HostAgent } from '../coordinator/agents.js';
import { CoordinatorError } from '../coordinator/envelope.js';
import { assertUnderRoots } from '../coordinator/start.js';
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

/**
 * The reason a prompt cannot go to a session now. The checks run in this order; the phone says each reason in its own words.
 */
export type CheckCode =
  | 'hooks_not_enabled'
  | 'session_id_invalid'
  | 'session_not_found'
  | 'session_not_background'
  | 'session_busy'
  | 'waiting_for_input'
  | 'session_not_running'
  | 'root_not_allowed'
  | 'host_read_failed';

export interface CheckReply {
  ok: boolean;
  /** The reason the prompt cannot go; null when it can. */
  code: CheckCode | null;
}

/**
 * The checks a prompt meets before it is sent, with nothing registered and nothing sent: the coordinator is on, the session
 * is on the host, it is a background session that is done, and its directory is under OMC_COORDINATOR_MCP_ROOTS.
 */
export function checkSession(session: string, env: NodeJS.ProcessEnv = process.env): CheckReply {
  if (!coordinatorEnabled()) return refused('hooks_not_enabled');
  if (!isCoordinatorKey(session)) return refused('session_id_invalid');
  const starter = env.OMC_JEV_SESSION_STARTER?.trim() || 'claude';
  let rows: HostAgent[];
  try {
    rows = readHostAgents(starter, env);
  } catch (error) {
    if (error instanceof CoordinatorError) return refused('host_read_failed');
    throw error;
  }
  const row = rows.find((item) => item.sessionId === session);
  if (row === undefined) return refused('session_not_found');
  if (typeof row.state !== 'string') {
    // An interactive session has only a status; the coordinator sends only to a background session that is done.
    if (row.status === 'busy') return refused('session_busy');
    if (row.status === 'waiting') return refused('waiting_for_input');
    return refused('session_not_background');
  }
  if (row.state === 'working') return refused('session_busy');
  if (row.state === 'blocked') return refused('waiting_for_input');
  if (row.state !== 'done') return refused('session_not_running');
  try {
    assertUnderRoots(typeof row.cwd === 'string' ? row.cwd : '', env);
  } catch (error) {
    if (error instanceof CoordinatorError) return refused('root_not_allowed');
    throw error;
  }
  return { ok: true, code: null };
}

function refused(code: CheckCode): CheckReply {
  return { ok: false, code };
}

/** A turn is the number of the log position an earlier reply named. */
function turnOf(value: string): number {
  if (!/^[0-9]+$/.test(value)) throw new RangeError('the turn is the whole number of an earlier reply');
  return Number(value);
}
