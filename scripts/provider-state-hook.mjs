#!/usr/bin/env node

/**
 * Provider state hook of a team worker. Writes the worker's provider-state.json from one hook event of the provider.
 * Usage: provider-state-hook.mjs <codex|cursor> [event name, for cursor]
 *
 * Codex: the event is the hook_event_name of the hook input on stdin; the table in codexState maps it to a state.
 * Cursor: the event name is the second argument and the table in cursorState maps it to a state; the conversation is conversation_id.
 * Cursor reads an answer from stdout. Only win32 prints it here, on every path, because a Windows command has no shell after the script
 * to print it. Elsewhere the shell of the command prints it, so the script stays silent.
 *
 * Writes only when the worker environment names this worker (OMC_TEAM_WORKER, OMC_TEAM_STATE_ROOT, OMC_WORKER_LAUNCH_ATTEMPT_ID),
 * the worker runs this provider, and the event is not from a sub-agent or from another session of the same launch that still
 * holds the record (see takesOver).
 * Never writes the prompt or the reply text.
 * Otherwise silent, and always exits 0. It imports only Node modules, because it is copied next to the provider.
 */

import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';

const MAX_INPUT_BYTES = 1024 * 1024;
const INPUT_TIMEOUT_MS = 2000;
const WORKER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ROLLOUT_FILE = /^rollout-.*\.jsonl$/;
// The end of a turn is near the tail of its rollout, so only this many last bytes are read.
const ROLLOUT_TAIL_BYTES = 256 * 1024;
const TURN_END_TYPES = new Set(['task_complete', 'turn_complete', 'turn_aborted']);
// On win32 a reader that holds the record file makes the rename fail for a moment; these retries wait out that moment.
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRIES = 5;
const RENAME_RETRY_MS = 20;

/** The state of a Codex hook event, or null when the event does not change the state. */
function codexState(event, input) {
  switch (event) {
    case 'SessionStart':
      // Codex sends the SessionStart of a compaction inside a turn, so a compaction leaves the state as it is.
      return input.source === 'compact' ? null : { state: 'idle' };
    case 'UserPromptSubmit':
    case 'PostToolUse':
      return { state: 'working' };
    case 'PreToolUse':
      return input.tool_name === 'request_user_input' ? { state: 'waiting', reason: 'question' } : { state: 'working' };
    case 'PermissionRequest':
      return { state: 'waiting', reason: 'permission' };
    case 'Stop':
      return { state: 'idle' };
    case 'Interrupt':
      return { state: 'idle', reason: 'interrupted' };
    default:
      return null;
  }
}

/** The state of a Cursor hook event, or null when the event does not change the state. A stop with status error failed; any stop that is not completed was interrupted. */
function cursorState(event, input) {
  switch (event) {
    case 'beforeSubmitPrompt':
    case 'preToolUse':
    case 'postToolUse':
    case 'postToolUseFailure':
      return { state: 'working' };
    case 'stop':
      if (input.status === 'error') return { state: 'failed', reason: 'provider_error' };
      if (input.status === undefined || input.status === null || input.status === 'completed') return { state: 'idle' };
      return { state: 'idle', reason: 'interrupted' };
    default:
      return null;
  }
}

function stateOf(provider, event, input) {
  return provider === 'codex' ? codexState(event, input) : cursorState(event, input);
}

/** Reads stdin up to MAX_INPUT_BYTES within INPUT_TIMEOUT_MS. Resolves null when the limit, the deadline or an error stops it. */
function readInput() {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(text);
    };
    const timer = setTimeout(() => finish(null), INPUT_TIMEOUT_MS);
    process.stdin.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_INPUT_BYTES) {
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => finish(null));
  });
}

/**
 * The hook input as an object; null when the text is missing, has no brace, is not JSON, or is not an object. Cursor on Windows
 * may prefix the input with a byte order mark, sometimes garbled into latin-1 text, so everything before the first brace is dropped.
 */
function parseInput(text) {
  if (text === null) return null;
  const start = text.indexOf('{');
  if (start === -1) return null;
  try {
    const value = JSON.parse(text.slice(start));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** The record of the file, or null when it is missing or not JSON. */
function readRecord(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return typeof value === 'object' && value !== null ? value : null;
  } catch {
    return null;
  }
}

/** The lines of the last ROLLOUT_TAIL_BYTES of a file; the first line is dropped when the read starts inside the file. Empty when the file cannot be read. */
function readTailLines(file) {
  try {
    const fd = openSync(file, 'r');
    try {
      const { size } = fstatSync(fd);
      const start = Math.max(0, size - ROLLOUT_TAIL_BYTES);
      const buffer = Buffer.alloc(size - start);
      const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
      const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
      if (start > 0) lines.shift();
      return lines;
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}

/** True when the line is the rollout event that ends the turn with the given id. */
function endsTurn(line, turnId) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return false;
  }
  const payload = record?.payload;
  return record?.type === 'event_msg' && typeof payload === 'object' && payload !== null && TURN_END_TYPES.has(payload.type) && payload.turn_id === turnId;
}

/** True when the rollout of the record's session shows the record's turn as ended, with an error or without one. */
function turnEnded(current) {
  const transcript = current.transcript_path;
  const turnId = current.turn_id;
  if (typeof transcript !== 'string' || typeof turnId !== 'string') return false;
  if (!isAbsolute(transcript) || !ROLLOUT_FILE.test(basename(transcript))) return false;
  return readTailLines(transcript).some((line) => endsTurn(line, turnId));
}

/**
 * Whether the event takes the record over from another session of the same launch. A clear always does. A startup, fork or
 * resume does when the record is idle or its turn has ended. A Codex prompt does only over an idle record. A Cursor prompt takes
 * over any record that is not working, so a new conversation takes over the record of a finished turn, while a turn that is still
 * working keeps its state.
 */
function takesOver(event, input, current) {
  if (event === 'UserPromptSubmit') return current?.state === 'idle';
  if (event === 'beforeSubmitPrompt') return current?.state !== 'working';
  if (event !== 'SessionStart') return false;
  if (input.source === 'clear') return true;
  return ['startup', 'fork', 'resume'].includes(input.source) && current !== null && (current.state === 'idle' || turnEnded(current));
}

/** Another session of the same launch owns the record: its events are left out. */
function ownedByOtherSession(current, launchAttemptId, sessionId) {
  return current !== null && current.launch_attempt_id === launchAttemptId && (current.session_id ?? null) !== (sessionId ?? null);
}

/** Renames the temporary file over the record; on win32 a transient rename error is retried a few times. */
async function renameRecord(temp, file) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(temp, file);
      return;
    } catch (error) {
      const transient = process.platform === 'win32' && RENAME_RETRY_CODES.has(error?.code);
      if (!transient || attempt >= RENAME_RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS));
    }
  }
}

/** Writes the record through a temporary file next to it and a rename, so a reader sees the old or the new file. */
async function writeRecord(file, record) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    await renameRecord(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // The temporary file was never created, or is already gone.
    }
    throw error;
  }
}

async function main() {
  const provider = process.argv[2];
  if (provider !== 'codex' && provider !== 'cursor') return;

  const env = process.env;
  const worker = env.OMC_TEAM_WORKER?.trim();
  const stateRoot = env.OMC_TEAM_STATE_ROOT?.trim();
  const launchAttemptId = env.OMC_WORKER_LAUNCH_ATTEMPT_ID?.trim();
  // Not a team worker, or not a launch of this provider: the hook is not ours to answer.
  if (!worker || !stateRoot || !launchAttemptId) return;
  if (env.OMC_WORKER_AGENT_TYPE !== provider) return;
  // An ACP worker's state is written by the ACP host.
  if (env.OMC_TEAM_WORKER_TRANSPORT === 'acp') return;
  const workerName = worker.split('/').pop();
  if (!WORKER_NAME.test(workerName)) return;

  const input = parseInput(await readInput());
  if (input === null) return;
  // An event of a sub-agent does not describe the worker's own session.
  if (input.agent_id) return;

  const event = provider === 'cursor' ? process.argv[3] : input.hook_event_name;
  const next = stateOf(provider, event, input);
  if (next === null) return;

  // Cursor names the conversation by conversation_id. Without it, or with a record that has no session_id, nested-session protection cannot apply, so the event is accepted.
  const sessionId = provider === 'cursor' ? (typeof input.conversation_id === 'string' ? input.conversation_id : null) : input.session_id;

  // The worker directory must already exist; it is never created here, so a missing one ends the hook silently.
  const file = join(stateRoot, 'workers', workerName, 'provider-state.json');
  const current = readRecord(file);
  const ownershipKnown = provider === 'codex' || (sessionId !== null && typeof current?.session_id === 'string');
  if (ownershipKnown && ownedByOtherSession(current, launchAttemptId, sessionId) && !takesOver(event, input, current)) return;

  const record = {
    schema_version: 1,
    provider,
    source: 'hook',
    launch_attempt_id: launchAttemptId,
    state: next.state,
    ...(next.reason === undefined ? {} : { reason: next.reason }),
    ...(typeof input.turn_id === 'string' ? { turn_id: input.turn_id } : {}),
    ...(typeof sessionId === 'string' ? { session_id: sessionId } : {}),
    ...(typeof input.transcript_path === 'string' ? { transcript_path: input.transcript_path } : {}),
    updated_at: new Date().toISOString(),
  };
  await writeRecord(file, record);
}

/** The answer Cursor reads from stdout: beforeSubmitPrompt continues the prompt, every other event takes an empty object. */
function writeCursorAnswer() {
  if (process.argv[2] !== 'cursor' || process.platform !== 'win32') return;
  try {
    writeSync(1, process.argv[3] === 'beforeSubmitPrompt' ? '{"continue":true}' : '{}');
  } catch {
    // The reader has gone, so there is nobody left to answer.
  }
}

main()
  .catch(() => undefined)
  .finally(() => {
    writeCursorAnswer();
    process.exit(0);
  });
