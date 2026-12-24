/* global process, Buffer */
/**
 * Classic-hook side of the Jev compaction module (hooks/jev-compaction.mjs, point `compaction`).
 *
 * Everything here runs only when OMC_JEV names the point `compaction` (named-only: `all` does not
 * enable it) and a key is set or the endpoint is a literal loopback address, like the module itself.
 * Every function is fail-open: an
 * error never changes what a hook outputs otherwise.
 *
 * 1. Work-state registry. PostToolUse (post-tool-verifier.mjs) and PostToolUseFailure
 *    (post-tool-use-failure.mjs) append small events per session and agent to
 *    <state dir>/compaction-registry/<session>.<agent|main>.jsonl: files changed by
 *    Write/Edit/MultiEdit/NotebookEdit, git commands that change a repository, open tasks (TodoWrite,
 *    TaskCreate, TaskUpdate, a plan tool's `items`) and the last tool error until a successful call of
 *    the same tool with the same key. Appending keeps parallel hooks from losing each other's events;
 *    the file is folded when read.
 * 2. Compaction log. The module cannot append, so it writes one JSON file per event to
 *    <state dir>/compaction-spool/<session>--*.json. SessionStart appends the files of its session to
 *    compaction.jsonl in the Jev log directory (next to shadow.jsonl) and removes them.
 * 3. After a compaction (SessionStart, source `compact`) the newest unclaimed module record of the
 *    session explains it. When the record says the built-in summary ran (fallback, shadow) or there is
 *    no record (`module_missing`), the registry goes to the model as additional context (at most
 *    REGISTRY_CHARS characters). After a Jev compaction the messages stayed verbatim, so the registry goes in only when that
 *    compaction removed something (see removedAfterJev), and then without the open tasks, which stay in the conversation.
 *    out. MISSING_TO_NOTIFY `module_missing` within a day give one systemMessage. With
 *    OMC_JEV_COMPACT_REGISTRY_BY_WINDOW=1 the limits of that text (characters, changed files, git
 *    lines, tasks) are multiplied by window / REFERENCE_WINDOW, `window` being that of the claimed
 *    record (see registryBudgets), a task list is written with up to TASKS_RECORD_CAP entries.
 *
 * 4. Pasted-text retention. With OMC_JEV_COMPACT_PASTES the module writes the pasted text it moves out of the conversation to
 *    <state dir>/compaction-pastes/<session>/<hash>.txt (see its header). SessionStart (any source but `compact`) first touches
 *    `.compaction` in the current session's directory, if there is one, then removes the other session directories whose newest
 *    file is older than OMC_JEV_PASTES_DAYS days (default 14; a whole number from 1 to 99999; `0` or any other value keeps
 *    everything). A link and anything outside that directory stay, and without a session id nothing is touched or removed. It
 *    runs only while the compaction point is enabled, and a session idle for longer than the days can find that a trace names a
 *    file that is gone.
 * 5. Archive retention. With OMC_JEV_COMPACT_ARCHIVE the module writes the calls and results it cuts to
 *    <state dir>/compaction-archive/<session>/<tool_use_id>.txt (see its header), and every compaction that archives touches
 *    `.compaction` in the session's directory. SessionStart (any source but `compact`) removes the other session directories whose
 *    newest file is older than OMC_JEV_ARCHIVE_DAYS days (default 14; a whole number from 1 to 99999; `0` or any other value keeps
 *    everything): the directory is renamed first, its plain files and then the empty directory are removed, a link is never followed
 *    or removed, the current session's directory stays, and nothing is removed without a session id. The work stops after
 *    ARCHIVE_SWEEP_MS (the rest waits for the next start); an error never changes what the hook outputs. A session idle for longer
 *    than the days can find that a trace names a file that is gone.
 *
 * <state dir> is OMC_JEV_LOG_DIR when set, else ~/.omc/state/jev: the module knows only the home
 * directory, not the project's state root. Registry text is masked with scripts/lib/jev-mask.mjs, the
 * masking the module uses for what it sends; task texts with that masking and then with scripts/lib/jev-series-mask.mjs (see taskText).
 */

import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, readdirSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, utimesSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { appendRegularFile, openRegularFile, readRegularFile, writeRegularFile } from './regular-file.mjs';
import { fileURLToPath } from 'node:url';

import { parseJevEnv, resolveJevLogMaxBytes, rotateJevLog } from '../jev-resolve.mjs';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { renderBinding } from './jev-binding.mjs';
import { maskSecrets } from './jev-mask.mjs';
import { cleanForJevLong } from './jev-series-mask.mjs';
import { unwrapSecretProxy } from './secret-substitute.mjs';
import { CHECKPOINT_MAX_AGE_MS, claimPreCompactCheckpointRestore, preparePreCompactCheckpointRestore } from './precompact-restore.mjs';
import { transcriptAgent } from './jev-task-list.mjs';

export const POINT = 'compaction';
export const REGISTRY_CHARS = 1500;
const MAX_FILES = 20;
const MAX_GIT = 5;
const MAX_TASKS = 15;
const MAX_REGISTRY_LINES = 5000;
// A module record older than this does not explain a compaction.
const RECORD_MATCH_MS = 15 * 60_000;
const MISSING_WINDOW_MS = 24 * 3600_000;
const MISSING_TO_NOTIFY = 3;
const MAX_AGE_MS = 7 * 24 * 3600_000;
const PASTES_DAYS_DEFAULT = 14;
const ARCHIVE_DAYS_DEFAULT = 14;
const ARCHIVE_SWEEP_MS = 200;
// A session directory the sweep renamed to be removed: the module names a session directory with [A-Za-z0-9_-] only, so this suffix never names a live one.
const ARCHIVE_DOOMED = '.removing';
// The file of a session directory that every compaction with the archive touches (the module's ARCHIVE_MARKER).
const ARCHIVE_MARKER = '.compaction';
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
export const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// git subcommands that change the repository or its remote (status, log and diff are not worth a line).
export const GIT_CHANGE = /\bgit(?:\.exe)?(?:\s+(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)|-c\s+\S+|--[a-z-]+(?:=\S+)?))*\s+(commit|push|pull|fetch|merge|rebase|reset|checkout|switch|restore|add|rm|mv|stash|tag|cherry-pick|revert|apply|am|worktree|clone|init|branch\s+(?:-[dDmMcC]\b|--delete|--move|[^-\s]))/;
const MODULE_FILE = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'hooks', 'jev-compaction.mjs');

// The context window, in tokens, at which the registry limits above apply as they are.
const REFERENCE_WINDOW = 400_000;
const REFERENCE_BUDGETS = { chars: REGISTRY_CHARS, files: MAX_FILES, git: MAX_GIT, tasks: MAX_TASKS };
// With the switch on, a task list is written with up to this many entries; the limit of the text applies when the file is read.
const TASKS_RECORD_CAP = 100;
// The characters of one task written to the registry, and those of its start the masks read.
const TASK_TEXT_CHARS = 150;
const TASK_SCAN_CHARS = 600;
// A window outside this range, in tokens, does not scale the limits.
const REGISTRY_WINDOW_MIN = 10_000;
const REGISTRY_WINDOW_MAX = 10_000_000;

export const MISSING_MESSAGE =
  '[OMC] The Jev compaction module (hooks/jev-compaction.mjs) left no record for 3 compactions in the last day, so they used the built-in summary. ' +
  'Mods need Claude Code v2.1.287 or later and are off with disableAllHooks or --safe-mode; `claude plugin validate` on the plugin directory lists the loaded hooks module.';

/** Is the point enabled (shadow or active) for this environment? */
export function compactionEnabled(env = process.env) {
  try { return parseJevEnv(POINT, env) !== 'off'; } catch { return false; }
}

/** OMC_JEV_COMPACT_REGISTRY_BY_WINDOW: on only for exactly `1` (surrounding spaces ignored). */
export function registryByWindowOn(env = process.env) {
  return String(env.OMC_JEV_COMPACT_REGISTRY_BY_WINDOW ?? '').trim() === '1';
}

/**
 * The registry limits for one context window: the values at REFERENCE_WINDOW multiplied by window / REFERENCE_WINDOW, each count at least 1.
 * A window that is not an integer from REGISTRY_WINDOW_MIN to REGISTRY_WINDOW_MAX gives the values at REFERENCE_WINDOW.
 */
export function registryBudgets(window) {
  const scalable = Number.isInteger(window) && window >= REGISTRY_WINDOW_MIN && window <= REGISTRY_WINDOW_MAX;
  const factor = scalable ? window / REFERENCE_WINDOW : 1;
  const scale = (n) => Math.max(1, Math.round(n * factor));
  return { chars: Math.round(REGISTRY_CHARS * factor), files: scale(MAX_FILES), git: scale(MAX_GIT), tasks: scale(MAX_TASKS) };
}

// How many entries of a task list are written per event.
const taskRecordCap = (env) => (registryByWindowOn(env) ? TASKS_RECORD_CAP : MAX_TASKS);

// The text of a task as it is written: each goes through both masks first, the shared one under the mask of a series (they read a bounded
// start of it), whatever the switch OMC_JEV_COMPACT_REGISTRY_BY_WINDOW is.
const taskText = (text) => oneLine(cleanForJevLong(maskSecrets(String(text ?? '').slice(0, TASK_SCAN_CHARS))), TASK_TEXT_CHARS);

/** Directory of the registry and the module's spool. */
export function stateDirOf(env = process.env) {
  return env.OMC_JEV_LOG_DIR || join(homedir(), '.omc', 'state', 'jev');
}

const safeName = (s) => String(s ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);

// The directory name of a session in compaction-archive: the same as archiveSegment of hooks/jev-compaction.mjs (an id that had to change, a Windows device name or an id of
// more than 80 characters gets a hash of the original, so two ids never share a directory).
const archiveFnv = (text, seed = 0x811c9dc5) => {
  let h = seed;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
};
function archiveSegment(id) {
  const raw = String(id ?? '');
  if (!raw) return '';
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, '_');
  if (clean === raw && clean.length <= 80 && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(clean)) return clean;
  return `${clean.slice(0, 63)}-${archiveFnv(raw) + archiveFnv(raw, 0x050c5d1f)}`;
}
const oneLine = (s, max) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait */ } };

// The session and the agent are joined by a dot: safeName never yields a dot, so the join is unambiguous, while a `--` could also occur inside an id.
export function registryPath(sessionId, agentId, env = process.env) {
  return join(stateDirOf(env), 'compaction-registry', `${safeName(sessionId)}.${agentId ? safeName(agentId) : 'main'}.jsonl`);
}

/** The file the module writes the owner's prohibitions to before the host's summary runs (OMC_JEV_COMPACT_BINDING=active). */
export function bindingPath(sessionId, agentId, env = process.env) {
  return join(stateDirOf(env), 'compaction-binding', `${safeName(sessionId)}.${agentId ? safeName(agentId) : 'main'}.json`);
}

// Small whole-file state; a failed write keeps the old content (the next event writes again).
function writeAtomic(path, text) {
  try { atomicWriteFileSync(path, text); return true; } catch { return false; }
}

function readJson(path, fallback) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return JSON.parse(readRegularFile(path)); } catch (error) { if (error?.code === 'ENOENT') return fallback; sleepSync(3); }
  }
  return fallback;
}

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
 * Registry events of one PostToolUse ("post") or PostToolUseFailure ("failure") input. `listRecord` is the task list of the agent after a
 * list call (see recordListCall in jev-task-list.mjs), or null: the open tasks of that list are the tasks event of the call.
 */
export function recordCompactionState(kind, data, env = process.env, listRecord = null) {
  try {
    const sessionId = data?.session_id || data?.sessionId;
    if (!sessionId || !compactionEnabled(env)) return;
    const tool = String(data.tool_name || data.toolName || '');
    const rawInput = data.tool_input ?? data.toolInput;
    const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
    const key = errorDigest(tool, input);
    const path = registryPath(sessionId, data.agent_id || data.agentId, env);
    const marker = path.replace(/\.jsonl$/, '.open-error.json');
    const open = existsSync(marker) ? readJson(marker, null) : null;
    const events = deriveCompactionEvents(kind, data, env, listRecord, open);
    if (kind === 'failure') writeAtomic(marker, JSON.stringify({ tool, key }));
    else if (open && open.tool === tool && open.key === key) { try { rmSync(marker, { force: true }); } catch { /* resolved next time */ } }
    if (!events.length) return;
    mkdirSync(dirname(path), { recursive: true });
    appendRegularFile(path, events.map((ev) => JSON.stringify(ev)).join('\n') + '\n');
  } catch { /* the registry never breaks a hook */ }
}

/**
 * The registry events of one PostToolUse ("post") or PostToolUseFailure ("failure") input, as a pure function: no file is read or
 * written. `openError` is the open error of this input's tool and key as `{tool, key}` (key: errorDigest) or null: a post that resolves it gives an `ok`
 * event. `listRecord` is the task list of the agent after a list call (see recordListCall in jev-task-list.mjs), or null: the open
 * tasks of that list are the tasks event of the call. The session journal (session-journal.mjs) uses the same events, so files,
 * git and tasks count the same in both.
 */
export function deriveCompactionEvents(kind, data, env = process.env, listRecord = null, openError = null) {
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
    events.push({ t: 'tasks', v: input.todos.filter((x) => x && x.status !== 'completed').slice(0, taskRecordCap(env)).map((x) => ({ text: taskText(x.content ?? x.activeForm), status: String(x.status ?? '') })) });
  } else if (/(^|__)update_plan$/.test(tool) && Array.isArray(input.items)) {
    events.push({ t: 'tasks', v: input.items.filter((x) => x && x.status !== 'completed').slice(0, taskRecordCap(env)).map((x) => ({ text: taskText(x.content), status: String(x.status ?? '') })) });
  } else if (/(^|__)task_list$/.test(tool) && Array.isArray(listRecord?.items)) {
    events.push({ t: 'tasks', v: listRecord.items.filter((x) => x && x.status !== 'completed').slice(0, taskRecordCap(env)).map((x) => ({ text: taskText(x.content), status: String(x.status ?? '') })) });
  } else if (tool === 'TaskCreate' && (input.subject || input.description)) {
    events.push({ t: 'task+', id: taskIdOf(data.tool_response) ?? null, text: taskText(input.subject || input.description) });
  } else if (tool === 'TaskUpdate' && input.taskId !== undefined) {
    events.push({ t: 'task~', id: String(input.taskId), status: String(input.status ?? ''), ...(input.subject ? { text: taskText(input.subject) } : {}) });
  }
  return events;
}

/** The registry folded from its event file: {files, git, tasks, error}, its lists within `budgets`, or undefined without a file. */
export function foldRegistry(sessionId, agentId, env = process.env, budgets = REFERENCE_BUDGETS) {
  let text;
  try { text = readRegularFile(registryPath(sessionId, agentId, env)); } catch { return undefined; }
  const reg = { files: [], git: [], tasks: [], error: null };
  for (const line of text.split('\n').slice(-MAX_REGISTRY_LINES)) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.t === 'file') reg.files = reg.files.filter((p) => p !== ev.v).concat(ev.v).slice(-budgets.files);
    else if (ev.t === 'git') reg.git = reg.git.concat(ev.v).slice(-budgets.git);
    else if (ev.t === 'tasks' && Array.isArray(ev.v)) reg.tasks = ev.v.slice(0, budgets.tasks); // the first tasks of a list stay
    else if (ev.t === 'task+') reg.tasks = reg.tasks.filter((x) => !ev.id || x.id !== ev.id).concat({ ...(ev.id ? { id: ev.id } : {}), text: ev.text, status: 'pending' }).slice(-budgets.tasks);
    else if (ev.t === 'task~') {
      if (ev.status === 'completed' || ev.status === 'deleted') reg.tasks = reg.tasks.filter((x) => x.id !== ev.id);
      else reg.tasks = reg.tasks.map((x) => (x.id === ev.id ? { ...x, ...(ev.status ? { status: ev.status } : {}), ...(ev.text ? { text: ev.text } : {}) } : x));
    } else if (ev.t === 'error') reg.error = ev;
    else if (ev.t === 'ok') reg.error = null;
  }
  return reg;
}

const STATUS_LABEL = { in_progress: 'in progress', pending: 'pending' };

/** The open tasks of a registry as one line; abandoned tasks are not open. null when no task is open. */
export function openTasksLine(tasks) {
  const open = tasks.filter((x) => x.status !== 'abandoned');
  if (open.length === 0) return null;
  return 'Open tasks: ' + open.map((x) => `[${STATUS_LABEL[x.status] || x.status || '?'}] ${x.text}`).join('; ');
}

/**
 * The registry as text for the model, at most `budgets.chars` characters (REGISTRY_CHARS by default); '' when there is nothing to say.
 * `options.afterJev`: the text follows a Jev compaction that removed something, so the open tasks are left out (see afterSessionStart).
 */
export function renderRegistry(sessionId, agentId, env = process.env, writers, budgets = REFERENCE_BUDGETS, options = {}) {
  const reg = foldRegistry(sessionId, agentId, env, budgets);
  if (!reg) return '';
  const lines = [];
  // After a Jev compaction (options.afterJev) the tasks stay in the conversation, so they are not written again.
  const tasksLine = options.afterJev ? null : openTasksLine(reg.tasks);
  if (tasksLine) lines.push(tasksLine);
  if (reg.error) lines.push(`Last tool error with no later successful call of the same: ${reg.error.tool}(${reg.error.input}): ${reg.error.text}`);
  if (reg.git.length) lines.push('Recent git changes: ' + reg.git.join(' | '));
  // With the cleaning writers of the SessionStart hook a changed file is written exactly (escaped, not cleaned), and a text over
  // the limit is cut by whole lines.
  const files = writers ? reg.files.map((file) => writers.escapeIdentifier(file, 250)) : [...reg.files];
  if (!lines.length && !files.length) return '';
  const head = options.afterJev
    ? '[OMC: work state from before the compaction; the calls that changed these files were removed from the conversation]'
    : '[OMC: work state from before the compaction that the summary may have left out]';
  let text;
  for (;;) { // drop the oldest changed files first until the text fits
    const fileLine = files.length ? [`Changed files (newest last): ${files.join('; ')}`] : [];
    text = [head, ...lines, ...fileLine].join('\n');
    if (text.length <= budgets.chars || !files.length) break;
    files.shift();
  }
  if (writers) return writers.fitLines(text, budgets.chars);
  return text.length > budgets.chars ? text.slice(0, budgets.chars - 1) + '\u2026' : text;
}

function appendRows(logDir, rows, env = process.env) {
  if (!rows.length) return true;
  try {
    mkdirSync(logDir, { recursive: true });
    const compactionPath = join(logDir, 'compaction.jsonl');
    // Apply the rotation limit to the compaction log like other Jev logs (OMC_JEV_LOG_MAX_MB)
    rotateJevLog(compactionPath, resolveJevLogMaxBytes(env));
    appendRegularFile(compactionPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return true;
  } catch { return false; }
}

// A session that started before the module file was installed runs the classic hooks of the new
// version but not the module (mods load at session start), so its compactions say nothing about it.
function startedBeforeModule(transcriptPath) {
  let installed;
  try { installed = statSync(MODULE_FILE).mtimeMs; } catch { return false; }
  if (!transcriptPath) return false;
  let head = '';
  try {
    const fd = openRegularFile(transcriptPath);
    try { const buf = Buffer.alloc(65536); head = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0)); } finally { closeSync(fd); }
  } catch { return false; }
  const m = /"timestamp"\s*:\s*"([^"]+)"/.exec(head);
  const started = m ? Date.parse(m[1]) : NaN;
  return Number.isFinite(started) && started < installed;
}

function noteMissing(stateDir, now) {
  const path = join(stateDir, 'compaction-missing.json');
  const state = readJson(path, {}) || {};
  const times = (Array.isArray(state.times) ? state.times : []).filter((t) => now - t < MISSING_WINDOW_MS).concat(now);
  const notify = times.length >= MISSING_TO_NOTIFY && !(state.notified_at && now - state.notified_at < MISSING_WINDOW_MS);
  try { writeAtomic(path, JSON.stringify({ times: times.slice(-20), notified_at: notify ? now : state.notified_at })); } catch { /* next time */ }
  return notify;
}

function sweep(dir, now) {
  try {
    for (const name of readdirSync(dir)) {
      try { if (now - statSync(join(dir, name)).mtimeMs > MAX_AGE_MS) rmSync(join(dir, name), { force: true }); } catch { /* gone */ }
    }
  } catch { /* no directory */ }
}

/** OMC_JEV_PASTES_DAYS: days a session directory of compaction-pastes is kept, a whole number from 1 to 99999 (unset or empty: the default); 0 or any other value: no removal. */
export function pastesDays(env = process.env) {
  const raw = String(env.OMC_JEV_PASTES_DAYS ?? '').trim();
  if (!raw) return PASTES_DAYS_DEFAULT;
  return /^[1-9]\d{0,4}$/.test(raw) ? Number(raw) : 0;
}

// Does the directory hold no file (nor itself) changed since `cutoff`? A directory that cannot be read counts as new.
function pastesDirIsOld(dir, cutoff) {
  try {
    if (statSync(dir).mtimeMs >= cutoff) return false;
    for (const name of readdirSync(dir)) if (lstatSync(join(dir, name)).mtimeMs >= cutoff) return false;
    return true;
  } catch { return false; }
}

/**
 * Marks the current session's directory of compaction-pastes as live (touches `.compaction` when the directory exists), then removes
 * the other session directories whose newest file is older than OMC_JEV_PASTES_DAYS days. Returns the number removed. A link stays;
 * without a session id nothing is touched or removed.
 */
export function sweepPastes(sessionId, now = Date.now(), env = process.env) {
  const days = pastesDays(env);
  if (!days || !sessionId) return 0;
  const root = join(stateDirOf(env), 'compaction-pastes');
  const current = safeName(sessionId);
  const cutoff = now - days * 24 * 3600_000;
  let removed = 0;
  try {
    // A session resumed after the days must not lose its files to the next start of another session.
    try {
      const marker = join(root, current, '.compaction');
      if (lstatSync(join(root, current)).isDirectory()) {
        writeRegularFile(marker, `${new Date(now).toISOString()}\n`);
        utimesSync(marker, new Date(now), new Date(now));
      }
    } catch { /* no directory of this session */ }
    for (const name of readdirSync(root)) {
      if (name === current) continue;
      const dir = join(root, name);
      try {
        if (!lstatSync(dir).isDirectory() || !pastesDirIsOld(dir, cutoff)) continue;
        rmSync(dir, { recursive: true, force: true });
        removed++;
      } catch { /* in use or gone: the next start tries again */ }
    }
  } catch { /* no directory */ }
  return removed;
}

/** OMC_JEV_ARCHIVE_DAYS: days a session directory of compaction-archive is kept, a whole number from 1 to 99999 (unset or empty: the default); 0 or any other value: no removal. */
export function archiveDays(env = process.env) {
  const raw = String(env.OMC_JEV_ARCHIVE_DAYS ?? '').trim();
  if (!raw) return ARCHIVE_DAYS_DEFAULT;
  return /^[1-9]\d{0,4}$/.test(raw) ? Number(raw) : 0;
}

// "old" when every plain file of the directory changed before the cutoff (the marker first), "new" when one is newer or the directory cannot be read, "stop" when `stop()` says the budget is
// over during the check (the directory waits for the next start).
function archiveFilesAge(dir, cutoff, stop) {
  try {
    const names = readdirSync(dir).sort((a, b) => (a === ARCHIVE_MARKER ? -1 : b === ARCHIVE_MARKER ? 1 : 0));
    for (const f of names) {
      if (stop()) return 'stop';
      const st = lstatSync(join(dir, f));
      if (st.isFile() && st.mtimeMs >= cutoff) return 'new';
    }
    return 'old';
  } catch { return 'new'; }
}

const insideDir = (path, dir) => path.toLowerCase().startsWith(dir.toLowerCase().replace(/[\\/]+$/, '') + sep);

/**
 * Removes the session directories of compaction-archive whose newest file is older than OMC_JEV_ARCHIVE_DAYS days: the directory is renamed to <name>.<random>.removing, its plain files are
 * removed, then the empty directory. Never the current session's directory, never a link (not followed, not removed), nothing outside the root (the real path stays inside it), nothing
 * without the current session's id. A directory already renamed is finished first, whatever its age. At most `budgetMs` of work (at least one file); the rest waits for the next start.
 * Returns the counts, or undefined when the retention is off, there is no root or no session id.
 */
export function sweepArchive(sessionId, now = Date.now(), env = process.env, budgetMs = ARCHIVE_SWEEP_MS) {
  const days = archiveDays(env);
  if (!days || !sessionId) return undefined;
  const t0 = performance.now();
  const root = join(stateDirOf(env), 'compaction-archive');
  let realRoot;
  try {
    if (lstatSync(root).isSymbolicLink()) return undefined;
    realRoot = realpathSync(root);
  } catch { return undefined; }
  const out = { days, removed_dirs: 0, removed_files: 0, removed_bytes: 0, links_skipped: 0, stopped: false, ms: 0 };
  const over = () => performance.now() - t0 >= budgetMs;
  const current = archiveSegment(sessionId);
  const cutoff = now - days * 24 * 3600_000;
  let names = [];
  try { names = readdirSync(root).sort(); } catch { return undefined; }
  const queue = names.filter((n) => n.endsWith(ARCHIVE_DOOMED));
  let checked = 0; // directories whose files were checked: the first check always runs
  for (const n of names) {
    if (n.endsWith(ARCHIVE_DOOMED) || n === current) continue;
    let st;
    try { st = lstatSync(join(root, n)); } catch { continue; }
    if (st.isSymbolicLink()) { out.links_skipped++; continue; }
    if (!st.isDirectory() || st.mtimeMs >= cutoff) continue;
    const age = archiveFilesAge(join(root, n), cutoff, () => over() && (checked > 0 || out.removed_files > 0));
    checked++;
    if (age === 'stop') { out.stopped = true; break; }
    if (age === 'old') queue.push(n);
  }
  for (let q = 0; q < queue.length; q++) {
    const n = queue[q];
    let dir = join(root, n);
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink()) { out.links_skipped++; continue; }
      if (!st.isDirectory() || !insideDir(realpathSync(dir), realRoot)) continue;
      if (!n.endsWith(ARCHIVE_DOOMED)) {
        const doomed = `${dir}.${Math.random().toString(36).slice(2, 8)}${ARCHIVE_DOOMED}`;
        renameSync(dir, doomed);
        dir = doomed;
      }
      let left = 0;
      let halted = false;
      for (const f of readdirSync(dir)) {
        if (over() && (out.removed_files || out.removed_dirs)) { out.stopped = true; halted = true; break; }
        const p = join(dir, f);
        const fst = lstatSync(p);
        if (fst.isSymbolicLink()) { out.links_skipped++; left++; continue; }
        if (!fst.isFile()) { left++; continue; }
        unlinkSync(p);
        out.removed_files++;
        out.removed_bytes += fst.size;
      }
      if (halted) break;
      if (!left) { rmdirSync(dir); out.removed_dirs++; }
    } catch { /* in use or removed meanwhile: the next start tries again */ }
    if (over()) { out.stopped = out.stopped || q < queue.length - 1; break; }
  }
  out.ms = Math.round(performance.now() - t0);
  return out;
}

// OMC_JEV_CHECKPOINT=active is the only value that turns the checkpoint on.
export const checkpointOn = (env = process.env) => String(env.OMC_JEV_CHECKPOINT ?? '').trim() === 'active';

// Removes the module's checkpoints (checkpoint-jev-*.json in the state dir) whose created_at is older than the restore's age bound. A file that
// cannot be read or has no time is kept: nothing the module wrote is removed on a guess.
function pruneJevCheckpoints(dir, now) {
  let names;
  try { names = readdirSync(dir).filter((n) => /^checkpoint-jev-.+\.json$/.test(n)); } catch { return; }
  for (const name of names) {
    try {
      const created = Date.parse(JSON.parse(readRegularFile(join(dir, name)))?.created_at);
      if (Number.isFinite(created) && now - created > CHECKPOINT_MAX_AGE_MS) rmSync(join(dir, name), { force: true });
    } catch { /* kept: unreadable */ }
  }
}

// After a Jev compaction the host does not run the PreCompact hook, so the module wrote its checkpoint (trigger `jev`, checkpoint-jev-*.json in the
// state dir) before the compaction. This moves the newest one of the session into <omcRoot>/state/checkpoints and restores it with the renderer of
// precompact-restore.mjs, claiming its restored marker so that a later SessionStart does not restore it again. Checkpoints older than the restore's
// age bound are removed. Fail-open like everything here: an error returns null and changes nothing else.
export function restoreJevCheckpoint(sessionId, env = process.env, omcRoot, writers) {
  try {
    const dir = stateDirOf(env);
    const now = Date.now();
    pruneJevCheckpoints(dir, now);
    let files;
    try { files = readdirSync(dir).filter((n) => /^checkpoint-jev-.+\.json$/.test(n)).sort().reverse(); } catch { return null; } // newest first
    if (!files.length || !omcRoot) return null;
    let picked; // the newest file of this session
    for (const name of files) {
      let raw; let parsed;
      try { raw = readRegularFile(join(dir, name)); parsed = JSON.parse(raw); } catch { continue; } // unreadable or unparsable: skipped, never deleted
      if (!picked && parsed?.session_id === sessionId && Number.isFinite(Date.parse(parsed.created_at))) picked = { name, raw, checkpoint: parsed };
    }
    if (!picked) return null;
    const target = join(omcRoot, 'state', 'checkpoints'); // the directory the upstream restore reads
    mkdirSync(target, { recursive: true });
    // The upstream file name, with the session: two sessions can share a created_at, and writeAtomic would replace the other one's file.
    const base = `checkpoint-${picked.checkpoint.created_at.replace(/[:.]/g, '-')}-${archiveSegment(sessionId)}`;
    let destination = join(target, `${base}.json`);
    if (!writeAtomic(destination, picked.raw)) {
      destination = join(target, `${base}-${process.pid}.json`); // name clash fallback
      if (!writeAtomic(destination, picked.raw)) return null;
    }
    try {
      for (const name of readdirSync(target)) { // retention of the checkpoints directory
        if (!/^checkpoint-.+\.json$/.test(name)) continue; // the file pattern the upstream restore reads
        try { const created = Date.parse(JSON.parse(readRegularFile(join(target, name)))?.created_at); if (Number.isFinite(created) && now - created > CHECKPOINT_MAX_AGE_MS) rmSync(join(target, name), { force: true }); } catch { /* skip unreadable */ }
      }
    } catch { /* retention never breaks the restore */ }
    const prepared = preparePreCompactCheckpointRestore(omcRoot, sessionId, writers);
    if (!prepared) return null; // the source stays in the state dir
    const status = claimPreCompactCheckpointRestore(omcRoot, sessionId, prepared.path, prepared.created_at, prepared.mtime_ms, prepared.checkpoint_sha256);
    if (status !== 'written') return null; // contended: the source stays, the next SessionStart restores it
    try { rmSync(join(dir, picked.name), { force: true }); } catch { /* the marker claims the checkpoint anyway */ }
    return prepared.text;
  } catch { return null; }
}

// The session's spool files: [{name, record}], record undefined for an unreadable file.
function readSpool(spoolDir, sessionId) {
  // The hook writes <safe session>--<Date.now()>-<base36>.json; the rest after the prefix must have exactly that shape, so the
  // records of a session whose id starts with this one and contains -- are not taken.
  const prefix = `${safeName(sessionId)}--`;
  let names = [];
  try { names = readdirSync(spoolDir).filter((n) => n.startsWith(prefix) && /^\d+-[A-Za-z0-9]*\.json$/.test(n.slice(prefix.length))).sort(); } catch { return []; }
  return names.map((name) => {
    let record;
    try { record = JSON.parse(readRegularFile(join(spoolDir, name))); } catch { record = undefined; }
    return { name, record: record && typeof record === 'object' ? record : undefined };
  });
}

// A record that compacted the conversation: a module compaction, or a /cut that removed groups (a refused cut compacted nothing).
const isCompactionRecord = (record) => record?.event === 'compact' || (record?.event === 'cut' && record.result === 'cut');

// The compaction a SessionStart reports: the module record of the subagent its transcript names (no other record then), else,
// only when the transcript names no agent, the newest main-loop record, else the newest record within RECORD_MATCH_MS. The last step is for a
// subagent's compaction whose SessionStart names no agent (its agent_id was empty in our runs): without
// it that compaction would count as module_missing.
function claim(entries, data, now) {
  const fresh = entries
    .filter((x) => isCompactionRecord(x.record) && now - Date.parse(x.record.ts) < RECORD_MATCH_MS)
    .sort((a, b) => Date.parse(b.record.ts) - Date.parse(a.record.ts));
  const agent = transcriptAgent(data.transcript_path);
  // A named subagent with no record of its own gets none: the main loop's or another agent's record is not its compaction.
  if (agent) return fresh.find((x) => x.record.agent_id === agent || x.record.agent_id === `agent-${agent}`);
  return fresh.find((x) => x.record.agent_id === null || x.record.agent_id === undefined) || fresh[0];
}

/**
 * The agent of the compaction record SessionStart claims (see claim), null for the main thread or when none is claimed. The session journal
 * names its agent by this when the SessionStart names none. Reads the spool only: afterSessionStart claims the record again.
 */
export function claimedCompactionAgent(data, env = process.env) {
  const sessionId = data?.session_id || data?.sessionId;
  // The same switches as the registry path of session-start (jevCompactionAfterSessionStart): without them no record is claimed.
  if (!sessionId || data.source !== 'compact' || !(env.OMC_JEV || '').includes('compaction') || !compactionEnabled(env)) return null;
  const claimed = claim(readSpool(join(stateDirOf(env), 'compaction-spool'), sessionId), data, Date.now());
  return claimed?.record.agent_id ?? null;
}

// The owner's prohibitions a SessionStart after a compaction puts back into the context (the module writes them, see hooks/jev-compaction.mjs keepBinding).
const bindingOn = (env) => String(env.OMC_JEV_COMPACT_BINDING ?? '').trim() === 'active';
// The binding file of the claimed record: read and removed here, whatever it holds; its blocks count only when its ts is the record's.
function takeBinding(sessionId, record, env) {
  const path = bindingPath(sessionId, record.agent_id, env);
  const saved = readJson(path, undefined);
  try { rmSync(path, { force: true }); } catch { /* the startup sweep removes it */ }
  return saved && saved.ts === record.ts ? renderBinding(saved.blocks).text : '';
}

// A Jev compaction that cut calls from the conversation (cascade_dropped), merged traces (series) or left a checkpoint: the files those calls changed are then named only by the registry.
const removedAfterJev = (record) => record.cascade_dropped > 0 || Boolean(record.series?.installed) || Boolean(record.checkpoint?.installed);

/**
 * SessionStart: move the session's module records to compaction.jsonl; after a compaction return
 * {context?, systemMessage?} for the hook output. `logDir` is the Jev log directory of the session's
 * state root (where shadow.jsonl goes). `writers` (optional) is the text cleaning module of the hook: with it
 * the changed files in the registry text are written exactly (see renderRegistry). `omcRoot` (optional) is the state root of the
 * session, where a Jev checkpoint is restored with OMC_JEV_CHECKPOINT=active. `journal` is true when the session journal's
 * block (session-journal.mjs) goes into the same context: the registry text then stays out, since the block carries the same events.
 * `registryDue` (in the result, after a compaction) says whether the registry rule wants the work state in the context at all.
 */
export function afterSessionStart(data, { logDir, writers, omcRoot, journal = false } = {}, env = process.env) {
  try {
    if (!compactionEnabled(env)) return {};
    const sessionId = data?.session_id || data?.sessionId;
    if (!sessionId) return {};
    const now = Date.now();
    const stateDir = stateDirOf(env);
    const spoolDir = join(stateDir, 'compaction-spool');
    const target = env.OMC_JEV_LOG_DIR || logDir || stateDir;
    const entries = readSpool(spoolDir, sessionId);
    const claimed = data.source === 'compact' ? claim(entries, data, now) : undefined;
    // Fresh compact records another SessionStart of this session will claim stay in the spool.
    const merged = entries.filter((x) => x === claimed || !(isCompactionRecord(x.record) && now - Date.parse(x.record.ts) < RECORD_MATCH_MS && data.source === 'compact'));
    const rows = merged.map((x) => x.record ?? { ts: new Date(now).toISOString(), point: POINT, event: 'bad_module_file', session_id: sessionId, agent_id: null, file: x.name });
    const out = {};
    // A /cut is no module compaction: it is never missing its record, and the registry and the checkpoint stay out of its context.
    if (data.source === 'compact' && claimed?.record.event !== 'cut') {
      const agent = claimed ? claimed.record.agent_id : (transcriptAgent(data.transcript_path) ?? data.agent_id ?? null);
      if (!claimed && startedBeforeModule(data.transcript_path)) {
        // The session started before the module was installed: not a missing module, but the built-in
        // summary ran, so the registry still goes in.
        rows.push({ ts: new Date(now).toISOString(), point: POINT, event: 'session_before_module', session_id: sessionId, agent_id: data.agent_id ?? null });
      } else if (!claimed) {
        rows.push({ ts: new Date(now).toISOString(), point: POINT, event: 'module_missing', session_id: sessionId, agent_id: data.agent_id ?? null, agent_type: data.agent_type ?? null });
        if (noteMissing(stateDir, now)) out.systemMessage = MISSING_MESSAGE;
      }
      const due = !claimed || claimed.record.result !== 'jev' || removedAfterJev(claimed.record);
      if (journal) out.registryDue = due;
      if (due) {
        const budgets = registryByWindowOn(env) && claimed ? registryBudgets(claimed.record.window) : undefined;
        const text = journal ? '' : renderRegistry(sessionId, agent, env, writers, budgets, { afterJev: claimed?.record.result === 'jev' });
        // The owner's prohibitions go after the registry text, in the same context, after an empty line.
        const binding = claimed && bindingOn(env) ? takeBinding(sessionId, claimed.record, env) : '';
        const context = [text, binding].filter(Boolean).join('\n\n');
        if (context) out.context = context;
      } else if (omcRoot && checkpointOn(env)) {
        // A Jev compaction that removed nothing kept the conversation whole, so the registry would only repeat it: the checkpoint restores the current work.
        const restored = restoreJevCheckpoint(sessionId, env, omcRoot, writers);
        if (restored) out.context = restored;
      }
    } else if (journal && claimed?.record.event === 'cut') {
      // A /cut keeps the registry out of the context, so the session journal's block stays out too (the same rule).
      out.registryDue = false;
    }
    if (appendRows(target, rows, env)) {
      for (const x of merged) { try { rmSync(join(spoolDir, x.name), { force: true }); } catch { /* moved twice at worst */ } }
    }
    if (data.source === 'startup') {
      sweep(spoolDir, now);
      sweep(join(stateDir, 'compaction-registry'), now);
      sweep(join(stateDir, 'compaction-binding'), now);
      // A checkpoint that no SessionStart after its compaction claimed (the registry path ran instead) waits here for its age bound.
      if (checkpointOn(env)) pruneJevCheckpoints(stateDir, now);
    }
    if (data.source !== 'compact') {
      sweepPastes(sessionId, now, env);
      // The archive's retention never changes what the hook outputs; a row says what it removed (a link or a subdirectory that stays is no news at the next start).
      try {
        const swept = sweepArchive(sessionId, now, env);
        if (swept && (swept.removed_dirs || swept.removed_files || swept.stopped)) {
          appendRows(target, [{ ts: new Date(now).toISOString(), point: POINT, event: 'archive_retention', session_id: sessionId, agent_id: null, ...swept }], env);
        }
      } catch { /* retention never changes the hook output */ }
    }
    return out;
  } catch { return {}; }
}
