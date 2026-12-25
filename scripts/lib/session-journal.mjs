/* global process, Buffer */
/**
 * Session journal (OMC_COMPACT_STATE=1). One JSONL file per session and agent under <state root>/state/session-journal/, with
 * the prompts the user typed and the work-state events of the tool calls (see deriveCompactionEvents).
 * Rows are only appended: `seq` is the line number when the file is read and `turn` the count of prompt rows before a row, so
 * parallel hooks need no lock. Each open error has a marker file of its own next to the journal, named by its tool and digest, so a tool call
 * reads no row and parallel errors never overwrite one another. After a compaction journalBlock builds the
 * block SessionStart adds: a deterministic function of the rows, with no model and no clock. session_resume reads a row back.
 *
 * Text is masked with scripts/lib/jev-mask.mjs before it is written. Every function is fail-open: an error never changes what
 * a hook outputs.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { appendRegularFile, readRegularFile } from './regular-file.mjs';
import { maskSecrets } from './jev-mask.mjs';
import { loadSecretLiterals } from './secret-literals.mjs';
import { maskSecretLiterals } from './secret-mask.mjs';
import { unwrapSecretProxy } from './secret-substitute.mjs';
import { transcriptAgent } from './jev-task-list.mjs';
import { offRecordMarkedSync } from './off-record-gate.mjs';

export const JOURNAL_HEADER = '[OMC: work state from before the compaction, session journal]';
// The block's budget in bytes, header included.
export const BLOCK_MAX_BYTES = 2048;
// A line longer than this is not written out: the block names it with a pointer that session_resume reads back.
const LINE_MAX_BYTES = 640;
const RESUME_MAX_BYTES = 8192;
// A prompt is kept up to this many characters (after masking).
const PROMPT_STORE_CHARS = 8192;
const SECTION_MAX = 85;
// The pinned request keeps this many bytes of its head in the block; the pointer to the whole row follows them.
const PINNED_HEAD_BYTES = 500;
// A journal stops growing at this size. The files of a session not written for JOURNAL_KEEP_MS are removed (pruneSessionJournals).
const JOURNAL_MAX_BYTES = 4 * 1024 * 1024;
const JOURNAL_KEEP_MS = 30 * 24 * 3600 * 1000;
// Weights of a candidate line: an open error, a request, an edit, an open task, a git command.
const WEIGHT = { error: 900, request: 500, edit: 400, task: 300, git: 200 };
// The decay of a row by its age in turns, in thousandths: 0.25 + 0.75 * 2^(-age / 4), an integer table up to age 64, then the last value.
const DECAY_MILLI = Array.from({ length: 65 }, (_, age) => Math.round(250 + 750 * Math.pow(2, -age / 4)));
// Each line already taken from a section costs this factor for the next one of that section (0.7 ^ k).
const TAKEN_FACTOR = 0.7;

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// git subcommands that change the repository or its remote (status, log and diff are not worth a line).
const GIT_CHANGE = /\bgit(?:\.exe)?(?:\s+(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)|-c\s+\S+|--[a-z-]+(?:=\S+)?))*\s+(commit|push|pull|fetch|merge|rebase|reset|checkout|switch|restore|add|rm|mv|stash|tag|cherry-pick|revert|apply|am|worktree|clone|init|branch\s+(?:-[dDmMcC]\b|--delete|--move|[^-\s]))/;
// The entries of one task list written per event, the characters of one task, and those of its start the mask reads.
const MAX_TASKS = 15;
const TASK_TEXT_CHARS = 150;
const TASK_SCAN_CHARS = 600;

// The text the user types is a prompt row; text that a host or a tool writes under the user's name is not: these openings are its
// envelopes, notices and local command output.
export const NOT_USER_PREFIXES = [
  'Base directory for this skill:', 'Caveat:', '[Request interrupted', 'This session is being continued from a previous conversation',
  '<side-sessions-event>', '<ci-monitor-event>', '<scheduled-task', '<cross-session-message', 'Another Claude session sent a message:',
  '<task-notification', '[SYSTEM NOTIFICATION', '<system-reminder>', '<teammate-message', '<agent-message', '[MESSAGE FROM NON-USER SOURCE',
  '<command-name>', '<command-message>', '<local-command-stdout>', '<local-command-stderr>',
];

/** Is the journal on for this environment? Only exactly `1` (surrounding spaces ignored) turns it on. */
export function journalOn(env = process.env) {
  return String(env.OMC_COMPACT_STATE ?? '').trim() === '1';
}

const safeName = (s) => String(s ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
const bytes = (text) => Buffer.byteLength(text, 'utf8');
const squash = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const keyOf = (tool, key) => `${tool}\u0000${key}`;

const oneLine = (text, max) => { const line = squash(text); return line.length > max ? line.slice(0, max - 1) + '…' : line; };
const taskText = (text) => oneLine(maskSecrets(String(text ?? '').slice(0, TASK_SCAN_CHARS)), TASK_TEXT_CHARS);
const openTasks = (items, textOf) => ({ t: 'tasks', v: items.filter((x) => x && x.status !== 'completed').slice(0, MAX_TASKS).map((x) => ({ text: taskText(textOf(x)), status: String(x.status ?? '') })) });

function responseText(response) {
  if (typeof response === 'string') return response;
  try { return JSON.stringify(response ?? ''); } catch { return ''; }
}

// TaskCreate answers with the new id in its record or its text.
function taskIdOf(response) {
  const r = response && typeof response === 'object' ? response : {};
  const direct = r.task?.id ?? r.taskId ?? r.id;
  if (direct !== undefined && direct !== null) return String(direct);
  const m = /#\s*(\w+)|\btask\s+(?:id\s*)?[:#]?\s*(\w+)/i.exec(responseText(response));
  return m ? m[1] || m[2] : undefined;
}

/** What makes "the same call" for resolving an error: the file, the first two words of a command, the URL or the pattern. */
export function errorKey(tool, input) {
  const i = input && typeof input === 'object' ? input : {};
  if (typeof i.file_path === 'string') return i.file_path;
  if (typeof i.notebook_path === 'string') return i.notebook_path;
  if (typeof i.command === 'string') return unwrapSecretProxy(i.command).replace(/^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/, '').trim().split(/\s+/).slice(0, 2).join(' ');
  if (typeof i.url === 'string') return i.url;
  if (typeof i.pattern === 'string') return `${i.pattern} ${i.path ?? ''}`.trim();
  return `${tool} ${responseText(i).slice(0, 100)}`;
}

/** The stored form of errorKey: a digest, because the key can hold a URL credential or a command's secret and it stays in a file of the state directory. */
export function errorDigest(tool, input) {
  return createHash('sha256').update(errorKey(tool, input)).digest('hex');
}

/**
 * The work-state events of one PostToolUse ("post") or PostToolUseFailure ("failure") input, as a pure function: no file is read or
 * written. `openError` is the open error of this input's tool and key as `{tool, key}` (key: errorDigest) or null: a post that resolves
 * it gives an `ok` event. `listRecord` is the task list of the agent after a list call (see recordListCall in jev-task-list.mjs), or
 * null: the open tasks of that list are the tasks event of the call.
 */
export function deriveCompactionEvents(kind, data, listRecord = null, openError = null) {
  if (!data) return [];
  const tool = String(data.tool_name || data.toolName || '');
  const rawInput = data.tool_input ?? data.toolInput;
  const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const key = errorDigest(tool, input);
  const events = [];
  if (kind === 'failure') {
    const what = input.command ?? input.file_path ?? input.url ?? input.pattern ?? responseText(input);
    events.push({ t: 'error', tool, key, input: oneLine(maskSecrets(what), 160), text: oneLine(maskSecrets(data.error ?? responseText(data.tool_response)), 300) });
    return events;
  }
  if (openError && openError.tool === tool && openError.key === key) events.push({ t: 'ok' });
  if (FILE_TOOLS.has(tool)) {
    const file = input.file_path || input.notebook_path;
    if (typeof file === 'string' && file) events.push({ t: 'file', v: file });
  } else if (SHELL_TOOLS.has(tool) && typeof input.command === 'string' && GIT_CHANGE.test(input.command)) {
    events.push({ t: 'git', v: oneLine(maskSecrets(input.command, { keepGitHashes: true }), 200) });
  } else if (tool === 'TodoWrite' && Array.isArray(input.todos)) {
    events.push(openTasks(input.todos, (x) => x.content ?? x.activeForm));
  } else if (/(^|__)update_plan$/.test(tool) && Array.isArray(input.items)) {
    events.push(openTasks(input.items, (x) => x.content));
  } else if (/(^|__)task_list$/.test(tool) && Array.isArray(listRecord?.items)) {
    events.push(openTasks(listRecord.items, (x) => x.content));
  } else if (tool === 'TaskCreate' && (input.subject || input.description)) {
    events.push({ t: 'task+', id: taskIdOf(data.tool_response) ?? null, text: taskText(input.subject || input.description) });
  } else if (tool === 'TaskUpdate' && input.taskId !== undefined) {
    events.push({ t: 'task~', id: String(input.taskId), status: String(input.status ?? ''), ...(input.subject ? { text: taskText(input.subject) } : {}) });
  }
  return events;
}

// The longest prefix of `text`, in whole characters, that holds at most `max` bytes.
function capBytes(text, max) {
  let size = 0;
  let end = 0;
  for (const char of text) {
    const next = bytes(char);
    if (size + next > max) break;
    size += next;
    end += char.length;
  }
  return text.slice(0, end);
}

// An agent's name in its file name: the `agent-` prefix of a transcript file is not part of the id (see journalAgentOf).
const agentName = (agentId) => safeName(String(agentId).replace(/^agent-/, ''));

/** The journal file of a session and agent (null: the main thread), under the state root of the project. */
export function journalPath(stateRoot, sessionId, agentId = null) {
  return join(stateRoot, 'state', 'session-journal', `${safeName(sessionId)}--${agentId ? agentName(agentId) : 'main'}.jsonl`);
}

/** The agent a SessionStart's journal belongs to: the agent of its transcript, else its agent_id; null for the main thread. */
export function journalAgentOf(data) {
  return transcriptAgent(data?.transcript_path) ?? data?.agent_id ?? null;
}

// The marker of an open error: a file of its own next to the journal, named by the error's tool and digest.
const markerOf = (path, tool, key) => path.replace(/\.jsonl$/, `.open-${createHash('sha256').update(keyOf(tool, key)).digest('hex')}.json`);

function fileSize(path) {
  try { return statSync(path).size; } catch { return 0; }
}

// Appends rows unless the journal has reached its size cap; false when nothing was written.
function appendRows(path, rows) {
  if (fileSize(path) >= JOURNAL_MAX_BYTES) return false;
  mkdirSync(dirname(path), { recursive: true });
  appendRegularFile(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return true;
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
 * another session, an output of a background agent: NOT_USER_PREFIXES) gets no row. The stored secret literals are masked first, so a
 * value with no known shape is masked too; when the secret store cannot be read they cannot be masked, and no row is written.
 * An off-record session (OMC_OFF_RECORD=1) writes no row.
 */
export function recordPrompt(stateRoot, sessionId, agentId, prompt, env = process.env) {
  try {
    if (!journalOn(env) || !sessionId || !stateRoot || offRecordMarkedSync(sessionId, env)) return;
    const text = String(prompt ?? '');
    if (!text.trim() || NOT_USER_PREFIXES.some((prefix) => text.trimStart().startsWith(prefix))) return;
    const { literals, notice } = loadSecretLiterals();
    if (notice) return;
    const masked = maskSecrets(maskSecretLiterals(text, literals));
    appendRows(journalPath(stateRoot, sessionId, agentId), [{ t: 'prompt', text: masked.slice(0, PROMPT_STORE_CHARS) }]);
  } catch { /* the journal never breaks a hook */ }
}

/**
 * Appends the registry events of one PostToolUse ("post") or PostToolUseFailure ("failure") input (deriveCompactionEvents). An `ok`
 * row closes only the open error of the same tool and key: the open errors are kept in one marker file per tool and key, not read from the rows.
 * As for the prompts, an off-record session writes no row, and neither does a call while the secret store cannot be read.
 */
export function recordToolEvent(kind, data, stateRoot, { env = process.env, listRecord = null } = {}) {
  try {
    const sessionId = data?.session_id || data?.sessionId;
    if (!data || !journalOn(env) || !sessionId || !stateRoot || offRecordMarkedSync(sessionId, env)) return;
    if (loadSecretLiterals().notice) return;
    const agentId = data.agent_id || data.agentId || null;
    const path = journalPath(stateRoot, sessionId, agentId);
    const tool = String(data.tool_name || data.toolName || '');
    const rawInput = data.tool_input ?? data.toolInput;
    const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
    const key = errorDigest(tool, input);
    const marker = markerOf(path, tool, key);
    const events = deriveCompactionEvents(kind, data, listRecord, existsSync(marker) ? { tool, key } : null)
      .map((event) => (event.t === 'ok' ? { ...event, tool, key } : event));
    if (events.length === 0) return;
    // An error's marker is written after its row and a success's marker is removed before its row. Once every hook has finished, an error
    // that the rows leave open still has its marker, so a later success of the same tool and key closes it.
    if (events.some((event) => event.t === 'ok')) rmSync(marker, { force: true });
    if (!appendRows(path, events)) return;
    if (events.some((event) => event.t === 'error')) atomicWriteFileSync(marker, '');
  } catch { /* the journal never breaks a hook */ }
}

/**
 * Removes the journal files and open-error markers of the sessions not written for 30 days (SessionStart calls it once; a failure
 * leaves the files as they are).
 */
export function pruneSessionJournals(stateRoot, now = Date.now()) {
  const dir = join(stateRoot, 'state', 'session-journal');
  try {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (now - statSync(file).mtimeMs > JOURNAL_KEEP_MS) rmSync(file, { force: true });
    }
  } catch { /* retention is advisory */ }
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

// The rows folded into what the block can say: the requests, the open errors and tasks, the edits per file and the git commands.
function fold(rows) {
  const requests = [];
  const errorCounts = new Map();
  const files = new Map();
  const git = new Map();
  let tasks = [];
  for (const row of rows) {
    if (row.t === 'prompt') requests.push(row);
    else if (row.t === 'error') errorCounts.set(keyOf(row.tool, row.key), (errorCounts.get(keyOf(row.tool, row.key)) ?? 0) + 1);
    else if (row.t === 'file') files.set(row.v, { row, count: (files.get(row.v)?.count ?? 0) + 1 });
    else if (row.t === 'git') git.set(row.v, { row, count: (git.get(row.v)?.count ?? 0) + 1 });
    else if (row.t === 'tasks' && Array.isArray(row.v)) tasks = row.v.map((item) => ({ row, id: null, text: item.text, status: item.status }));
    else if (row.t === 'task+') tasks.push({ row, id: row.id ?? null, text: row.text, status: 'pending' });
    else if (row.t === 'task~') {
      for (const task of tasks) {
        if (task.id !== null && task.id === row.id) {
          task.status = row.status || task.status;
          if (row.text) task.text = row.text;
        }
      }
    }
  }
  // A completed or deleted task is no open task.
  const open = tasks.filter((task) => task.status !== 'completed' && task.status !== 'deleted');
  return { requests, errorCounts, files, git, tasks: open, errors: openErrors(rows) };
}

// 1 + floor(log2(repetitions)): a row that repeats counts more, but not in proportion.
function bonusOf(repetitions) {
  let bonus = 1;
  while (2 ** bonus <= repetitions) bonus += 1;
  return bonus;
}

const decayOf = (age) => DECAY_MILLI[Math.min(Math.max(age, 0), DECAY_MILLI.length - 1)];

// The lines of all sections chosen together within `room` bytes: each step takes the candidate with the best score per byte over every
// section, the score of a line already taken from its section counting 0.7 ^ k times less. So a long list of errors cannot take the
// room of the tasks and the files. A section's title costs once, with its first line taken. Returns the pools, each with its `taken`.
function pickAll(sections, room) {
  const pools = sections.map((section) => ({
    section,
    pool: [...section.candidates].sort((a, b) => b.seq - a.seq).slice(0, SECTION_MAX),
    taken: [],
  }));
  let used = 0;
  for (;;) {
    let best = null;
    for (const entry of pools) {
      for (const candidate of entry.pool) {
        const ratio = (candidate.score * Math.pow(TAKEN_FACTOR, entry.taken.length)) / candidate.bytes;
        if (!best || ratio > best.ratio || (ratio === best.ratio && candidate.seq > best.candidate.seq)) best = { entry, candidate, ratio };
      }
    }
    if (!best) return pools;
    best.entry.pool.splice(best.entry.pool.indexOf(best.candidate), 1);
    const cost = best.candidate.bytes + 1 + (best.entry.taken.length === 0 ? bytes(best.entry.section.title) + 1 : 0);
    if (used + cost <= room) {
      best.entry.taken.push(best.candidate);
      used += cost;
    }
  }
}

// The block of the rows, or '' when there are none. Its sections come in a fixed order: the last request (always), the open errors,
// the open tasks, the changed files with their edit counts, the git commands, the earlier requests.
function compose(rows, sessionId, agentId) {
  const state = fold(rows);
  const current = state.requests.length;
  // The pointer names the agent when the rows are an agent's: session_resume reads that agent's journal.
  const pointer = (seq, size) => `- #${seq} (${size} B) session_resume(session_id:${JSON.stringify(sessionId)}${agentId ? `, agent_id:${JSON.stringify(agentId)}` : ''}, seq:${seq})`;
  const candidate = (seq, row, body, weight, repetitions) => {
    const text = `- ${body}`;
    const full = bytes(text) > LINE_MAX_BYTES ? pointer(seq, bytes(text)) : text;
    return { seq, text: full, bytes: bytes(full), score: WEIGHT[weight] * decayOf(current - row.turn) * bonusOf(repetitions) };
  };
  const sections = [];
  const last = state.requests.at(-1);
  const sameText = new Map();
  for (const request of state.requests) sameText.set(request.text, (sameText.get(request.text) ?? 0) + 1);
  if (last) {
    // A newest request longer than a line keeps its head, and the pointer to the whole row follows it.
    const text = `- request: ${squash(last.text)}`;
    const full = bytes(text) > LINE_MAX_BYTES ? `${capBytes(text, PINNED_HEAD_BYTES)}\n${pointer(last.seq, bytes(text))}` : text;
    sections.push({ title: 'Last request:', pinned: true, candidates: [{ text: full, bytes: bytes(full) }] });
  }
  sections.push({
    title: 'Open errors:',
    candidates: [...state.errors.values()].map((row) => candidate(
      row.seq, row, `${row.tool} failed: ${row.input} -> ${row.text}`, 'error', state.errorCounts.get(keyOf(row.tool, row.key)) ?? 1,
    )),
  });
  sections.push({
    title: 'Open tasks:',
    candidates: state.tasks.map((task) => candidate(task.row.seq, task.row, `task (${task.status}): ${squash(task.text)}`, 'task', 1)),
  });
  sections.push({
    title: 'Changed files:',
    candidates: [...state.files.entries()].map(([path, file]) => candidate(
      file.row.seq, file.row, `${squash(path)} (${file.count} edits)`, 'edit', file.count,
    )),
  });
  sections.push({
    title: 'Git commands:',
    candidates: [...state.git.values()].map((item) => candidate(item.row.seq, item.row, `git: ${item.row.v}`, 'git', item.count)),
  });
  const earlier = state.requests.slice(0, -1);
  sections.push({
    title: 'Earlier requests:',
    candidates: earlier.map((request) => candidate(
      request.seq, request, `request: ${squash(request.text)}`, 'request', sameText.get(request.text) ?? 1,
    )),
  });
  const out = [JOURNAL_HEADER];
  let used = bytes(JOURNAL_HEADER) + 1;
  for (const section of sections.filter((item) => item.pinned)) {
    out.push(section.title, ...section.candidates.map((item) => item.text));
    used += bytes(section.title) + 1 + section.candidates.reduce((sum, item) => sum + item.bytes + 1, 0);
  }
  for (const { section, taken } of pickAll(sections.filter((item) => !item.pinned), BLOCK_MAX_BYTES - used)) {
    if (taken.length === 0) continue;
    out.push(section.title, ...taken.sort((a, b) => a.seq - b.seq).map((item) => item.text));
  }
  return out.length > 1 ? out.join('\n') : '';
}

/**
 * The block SessionStart adds after a compaction: '' when the session has no rows. Same rows, same bytes; at most
 * BLOCK_MAX_BYTES bytes, header included.
 */
export function journalBlock(stateRoot, sessionId, agentId = null) {
  try {
    const rows = readRows(journalPath(stateRoot, sessionId, agentId));
    return rows.length === 0 ? '' : compose(rows, sessionId, agentId);
  } catch { return ''; }
}

/**
 * session_resume: the whole masked row `seq` of a session's journal (at most RESUME_MAX_BYTES bytes), or without `seq` the block.
 * Throws for a session that has no journal, and for a seq that is not a row of it.
 */
export function sessionResume(stateRoot, sessionId, seq, agentId = null) {
  const path = journalPath(stateRoot, sessionId, agentId);
  let text;
  try { text = readRegularFile(path); } catch { throw new Error(`no session journal for session ${sessionId}`); }
  if (seq === undefined) return journalBlock(stateRoot, sessionId, agentId) || 'no work state recorded for this session';
  const row = parseRows(text).find((item) => item.seq === seq);
  if (!row) throw new Error(`no row ${seq} in the journal of session ${sessionId}`);
  const body = row.t === 'prompt'
    ? `#${row.seq} request:\n${row.text}`
    : `#${row.seq} ${JSON.stringify({ ...row, seq: undefined, turn: undefined })}`;
  return capBytes(body, RESUME_MAX_BYTES);
}
