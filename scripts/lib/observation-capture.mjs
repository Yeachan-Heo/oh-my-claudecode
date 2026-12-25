/**
 * Capture of one tool call for the observation queue (PostToolUse). No model call here: the event is a compact row. Nothing is
 * stored unless OMC_OBSERVATIONS=1, and nothing for an off-record session. Every failure is swallowed by the caller, so the
 * hook always exits 0.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { offRecordMarkedSync } from './off-record-gate.mjs';
import { stripPrivate } from './private-tags.mjs';
import {
  appendEvent,
  closeEvents,
  COMMAND_CHARS,
  observationsOn,
  openEvents,
  RESULT_READ_CHARS,
  RESULT_TAIL_CHARS,
  sanitizeText,
} from './observation-store.mjs';
import { loadSecretLiterals, maskStoredSecretsIn } from './secret-literals.mjs';

const PATH_FIELDS = ['file_path', 'path', 'notebook_path'];

// The text of a tool response: stdout and stderr of a Bash call, the text blocks of a content list, or the string itself. Any
// other shape is read as JSON.
function responseText(response) {
  if (typeof response === 'string') return response;
  if (!response || typeof response !== 'object') return '';
  if (typeof response.stdout === 'string' || typeof response.stderr === 'string') {
    return [response.stdout, response.stderr].filter((part) => typeof part === 'string' && part !== '').join('\n');
  }
  // A Grep response carries its matches as a string; a Read response carries the file text in file.content.
  if (typeof response.content === 'string') return response.content;
  if (typeof response.file?.content === 'string') return response.file.content;
  if (Array.isArray(response.content)) {
    return response.content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');
  }
  return JSON.stringify(response);
}

/**
 * The row of one tool call from the hook payload, or null for a payload without a tool name or a session. `secrets` holds the stored
 * secret literals (loadSecretLiterals). While the secret store cannot be read, the row keeps the tool, the session, the time and the
 * exit code, and no text.
 */
export function eventFromPayload(payload, now = Date.now(), secrets = loadSecretLiterals()) {
  if (!payload || typeof payload !== 'object' || typeof payload.tool_name !== 'string' || payload.tool_name === '') return null;
  const session = typeof payload.session_id === 'string' ? payload.session_id : '';
  if (session === '') return null;
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const paths = PATH_FIELDS.map((field) => input[field]).filter((value) => typeof value === 'string' && value !== '');
  const response = payload.tool_response;
  // Only a response that carries an integer exit code has one (Bash responses do not).
  const code = response && typeof response === 'object' ? (response.exit_code ?? response.exitCode) : undefined;
  const exitCode = Number.isInteger(code) ? code : null;
  if (secrets.notice !== '') return { session, ts: now, tool: payload.tool_name, paths: null, command: null, exit_code: exitCode, result_tail: '' };
  // Each field is masked with the stored secret literals over its whole text, before it is cut: a value that straddles a cut is then
  // masked as a whole. Private blocks are removed from the whole result text first: a block that starts before the read window would
  // leave its tail behind.
  const literals = secrets.literals;
  const text = maskStoredSecretsIn(stripPrivate(responseText(response)), literals).slice(-RESULT_READ_CHARS);
  return {
    session,
    ts: now,
    tool: payload.tool_name,
    paths: paths.length > 0 ? sanitizeText(maskStoredSecretsIn(paths.join('\n'), literals)) : null,
    command: typeof input.command === 'string' ? sanitizeText(maskStoredSecretsIn(input.command, literals)).slice(0, COMMAND_CHARS) : null,
    exit_code: exitCode,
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
    } finally {
      closeEvents(db);
    }
    await forwardObservation(event, env);
    return true;
  } catch {
    return false;
  }
}

/**
 * Queues the stored event for the relay when OMC_OBS_REMOTE=1. The queue lives in the built package (dist/), so a
 * missing build only skips the forwarding. The local row is already stored.
 */
async function forwardObservation(event, env) {
  if (String(env.OMC_OBS_REMOTE ?? '').trim() !== '1') return;
  try {
    const outboxPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'notifications', 'outbox.js');
    const outbox = await import(pathToFileURL(outboxPath).href);
    outbox.queueObservation(event, env);
  } catch {
    // Forwarding is best-effort and never affects the hook.
  }
}
