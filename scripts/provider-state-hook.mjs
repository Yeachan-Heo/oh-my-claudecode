#!/usr/bin/env node

/**
 * Provider state hook of a team worker. Writes the worker's provider-state.json from one hook event of the provider.
 * Usage: provider-state-hook.mjs <codex|cursor> [event name, for cursor]
 *
 * Codex: the event is the hook_event_name of the hook input on stdin; the table in codexState maps it to a state.
 * Cursor: the event name is the second argument; no state table is defined for it yet, so nothing is written.
 *
 * Writes only when the worker environment names this worker (OMC_TEAM_WORKER, OMC_TEAM_STATE_ROOT, OMC_WORKER_LAUNCH_ATTEMPT_ID),
 * the worker runs this provider, and the event is not from a sub-agent or from another session of the same launch.
 * Never writes the prompt or the reply text.
 * Silent: prints nothing, and always exits 0. It imports only Node modules, because it is copied next to the provider.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_INPUT_BYTES = 1024 * 1024;
const INPUT_TIMEOUT_MS = 2000;
const WORKER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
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

function stateOf(provider, event, input) {
  return provider === 'codex' ? codexState(event, input) : null;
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

/** The hook input as an object; null when the text is missing, not JSON, or not an object. */
function parseInput(text) {
  if (text === null) return null;
  try {
    const value = JSON.parse(text);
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

/**
 * A new Codex session takes the file over from another session of the same launch: a clear always, a startup, fork or
 * resume only when the current record is idle, so a turn that is still working keeps its state.
 */
function takesOver(event, input, current) {
  if (event !== 'SessionStart') return false;
  if (input.source === 'clear') return true;
  return ['startup', 'fork', 'resume'].includes(input.source) && current?.state === 'idle';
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

  // The worker directory must already exist; it is never created here, so a missing one ends the hook silently.
  const file = join(stateRoot, 'workers', workerName, 'provider-state.json');
  const current = readRecord(file);
  if (!takesOver(event, input, current) && ownedByOtherSession(current, launchAttemptId, input.session_id)) return;

  const record = {
    schema_version: 1,
    provider,
    source: 'hook',
    launch_attempt_id: launchAttemptId,
    state: next.state,
    ...(next.reason === undefined ? {} : { reason: next.reason }),
    ...(typeof input.turn_id === 'string' ? { turn_id: input.turn_id } : {}),
    ...(typeof input.session_id === 'string' ? { session_id: input.session_id } : {}),
    ...(typeof input.transcript_path === 'string' ? { transcript_path: input.transcript_path } : {}),
    updated_at: new Date().toISOString(),
  };
  await writeRecord(file, record);
}

main()
  .catch(() => undefined)
  .finally(() => process.exit(0));
