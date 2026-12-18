/* global process, Buffer */
/**
 * Session journal (OMC_COMPACT_STATE=1). One JSONL file per session and agent under <state root>/state/session-journal/, with
 * the prompts the user typed, the shell commands that are not git, and the events of the work-state registry (see
 * deriveCompactionEvents in jev-compaction-state.mjs). Rows are only appended: `seq` is the line number when the file is read
 * and `turn` the count of prompt rows before a row, so parallel hooks need no lock.
 *
 * Text is masked with scripts/lib/jev-mask.mjs before it is written. Every function is fail-open: an error never changes what
 * a hook outputs. The journal works without the Jev compaction point.
 */

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { appendRegularFile, readRegularFile } from './regular-file.mjs';
import { deriveCompactionEvents, errorKey, GIT_CHANGE, SHELL_TOOLS } from './jev-compaction-state.mjs';
import { maskSecrets } from './jev-mask.mjs';

const COMMAND_STORE_CHARS = 200;
// A prompt is kept up to this many characters (after masking).
const PROMPT_STORE_CHARS = 8192;

// The text the user types is a prompt row; text that a host or a tool writes under the user's name is not. The list is the one of
// hooks/jev-compaction.mjs (NOT_USER_PREFIXES): a copy, because the hook module is not loaded by the classic hooks.
export const NOT_USER_PREFIXES = [
  'Base directory for this skill:', 'Caveat:', '[Request interrupted', 'This session is being continued from a previous conversation',
  '<side-sessions-event>', '<ci-monitor-event>', '<scheduled-task', '<cross-session-message', 'Another Claude session sent a message:',
];

/** Is the journal on for this environment? Only exactly `1` (surrounding spaces ignored) turns it on. */
export function journalOn(env = process.env) {
  return String(env.OMC_COMPACT_STATE ?? '').trim() === '1';
}

const safeName = (s) => String(s ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
const squash = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const keyOf = (tool, key) => `${tool}\u0000${key}`;

/** The journal file of a session and agent (null: the main thread), under the state root of the project. */
export function journalPath(stateRoot, sessionId, agentId = null) {
  return join(stateRoot, 'state', 'session-journal', `${safeName(sessionId)}--${agentId ? safeName(agentId) : 'main'}.jsonl`);
}

function appendRows(path, rows) {
  mkdirSync(dirname(path), { recursive: true });
  appendRegularFile(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

// Rows of a journal text: each keeps its line number as `seq` and the count of prompt rows before it as `turn`. A line that is not
// JSON keeps its number and is skipped, so the numbers of the other rows do not move.
function parseRows(text) {
  const rows = [];
  let turn = 0;
  text.split('\n').forEach((line, index) => {
    if (!line) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (!row || typeof row !== 'object') return;
    rows.push({ ...row, seq: index + 1, turn });
    if (row.t === 'prompt') turn += 1;
  });
  return rows;
}

function readRows(path) {
  try { return parseRows(readRegularFile(path)); } catch { return []; }
}

/** The rows of a session's journal, oldest first; [] when there is none. */
export function readJournal(stateRoot, sessionId, agentId = null) {
  return readRows(journalPath(stateRoot, sessionId, agentId));
}

/**
 * Appends the prompt the user typed (UserPromptSubmit), masked. Text that is not the user's words (a scheduled task, a message from
 * another session, an output of a background agent: NOT_USER_PREFIXES) gets no row.
 */
export function recordPrompt(stateRoot, sessionId, agentId, prompt, env = process.env) {
  try {
    if (!journalOn(env) || !sessionId || !stateRoot) return;
    const text = String(prompt ?? '');
    if (!text.trim() || NOT_USER_PREFIXES.some((prefix) => text.trimStart().startsWith(prefix))) return;
    appendRows(journalPath(stateRoot, sessionId, agentId), [{ t: 'prompt', text: maskSecrets(text).slice(0, PROMPT_STORE_CHARS) }]);
  } catch { /* the journal never breaks a hook */ }
}

/**
 * Appends the events of one PostToolUse ("post") or PostToolUseFailure ("failure") input: the registry events (deriveCompactionEvents)
 * and, for a shell command that is not git, a `cmd` row. An `ok` row names the error it resolves by its tool and key.
 */
export function recordToolEvent(kind, data, stateRoot, { env = process.env, listRecord = null } = {}) {
  try {
    const sessionId = data?.session_id || data?.sessionId;
    if (!data || !journalOn(env) || !sessionId || !stateRoot) return;
    const agentId = data.agent_id || data.agentId || null;
    const path = journalPath(stateRoot, sessionId, agentId);
    const tool = String(data.tool_name || data.toolName || '');
    const rawInput = data.tool_input ?? data.toolInput;
    const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
    const key = errorKey(tool, input);
    const isOpen = openErrors(readRows(path)).has(keyOf(tool, key));
    const events = deriveCompactionEvents(kind, data, env, listRecord, isOpen ? { tool, key } : null)
      .map((event) => (event.t === 'ok' ? { ...event, tool, key } : event));
    if (kind !== 'failure' && SHELL_TOOLS.has(tool) && typeof input.command === 'string' && !GIT_CHANGE.test(input.command)) {
      events.push({ t: 'cmd', tool, key, v: squash(maskSecrets(input.command)).slice(0, COMMAND_STORE_CHARS) });
    }
    if (events.length) appendRows(path, events);
  } catch { /* the journal never breaks a hook */ }
}

// The errors still open, by tool and key, in the order of their latest error row. An `ok` row closes its error.
function openErrors(rows) {
  const open = new Map();
  for (const row of rows) {
    if (row.t === 'error') {
      open.delete(keyOf(row.tool, row.key));
      open.set(keyOf(row.tool, row.key), row);
    } else if (row.t === 'ok' && row.tool !== undefined) {
      open.delete(keyOf(row.tool, row.key));
    }
  }
  return open;
}
