/**
 * Capture of one tool call for the observation queue (PostToolUse). No model call here: the event is a compact row. Nothing is
 * stored unless OMC_OBSERVATIONS=1, and nothing for an off-record session. Every failure is swallowed by the caller, so the
 * hook always exits 0.
 */
import { offRecordMarkedSync } from './off-record-gate.mjs';
import {
  appendEvent,
  closeEvents,
  COMMAND_CHARS,
  observationsOn,
  openEvents,
  RESULT_TAIL_CHARS,
  sanitizeText,
} from './observation-store.mjs';

const PATH_FIELDS = ['file_path', 'path', 'notebook_path'];

/** The row of one tool call from the hook payload, or null for a payload without a tool name or a session. */
export function eventFromPayload(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object' || typeof payload.tool_name !== 'string' || payload.tool_name === '') return null;
  const session = typeof payload.session_id === 'string' ? payload.session_id : '';
  if (session === '') return null;
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const paths = PATH_FIELDS.map((field) => input[field]).filter((value) => typeof value === 'string' && value !== '');
  const response = payload.tool_response;
  const code = response && typeof response === 'object' ? (response.exit_code ?? response.exitCode) : undefined;
  const text = typeof response === 'string' ? response : response === undefined ? '' : JSON.stringify(response);
  return {
    session,
    ts: now,
    tool: payload.tool_name,
    paths: paths.length > 0 ? sanitizeText(paths.join('\n')) : null,
    command: typeof input.command === 'string' ? sanitizeText(input.command).slice(0, COMMAND_CHARS) : null,
    exit_code: Number.isInteger(code) ? code : null,
    result_tail: sanitizeText(text).slice(-RESULT_TAIL_CHARS),
  };
}

/**
 * Stores the event of one payload in the queue of `omcRoot`. Resolves true when a row was written. Off-record sessions are
 * checked before the store is opened. A failure (an unwritable state directory, a broken database) resolves false.
 */
export async function captureObservation(payload, { env = process.env, directory, omcRoot, isOff = offRecordMarkedSync } = {}) {
  try {
    if (!observationsOn(env)) return false;
    const event = eventFromPayload(payload);
    if (!event) return false;
    if (await isOff(event.session)) return false;
    const db = openEvents(omcRoot);
    if (!db) return false;
    try {
      appendEvent(db, event);
      return true;
    } finally {
      closeEvents(db);
    }
  } catch {
    return false;
  }
}
