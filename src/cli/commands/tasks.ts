/**
 * `omc tasks` - the task lists of the agents of a session, as the hooks saved them (opt-in: OMC_TASK_LIST=1), and the edits of the user on
 * the main list (done, drop, start, rm, append, import), which can be exported to TODO.md, and the sync of the main list with Azure DevOps
 * work items (ado, opt-in: OMC_TASK_ADO=1). The session is --session, else the
 * CLAUDE_CODE_SESSION_ID that the host sets in Bash. The list directory comes from taskListEnv, so a value set only in the env block of
 * settings.json is found too.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ITEMS_MAX, MAIN, PHASE_MAX, listPath, pruneJournal, readJournal, recordListCall, updateRejection } from '../../../scripts/lib/jev-task-list.mjs';
import { startTaskEventsServer } from '../../lib/task-events-server.js';
import { adoCommand, type AdoFlags } from '../../features/ado-sync/command.js';
import type { TaskListItem, TaskListRecord } from '../../../scripts/lib/jev-task-list.mjs';
import {
  listSessionKeys,
  readAgentList,
  taskListEnv,
} from '../../lib/task-list-read.js';

export interface TasksOptions {
  /** export: overwrite a TODO.md that is not in OMC list format. */
  force?: boolean;
  session?: string;
  agent?: string;
  json?: boolean;
  cwd?: string;
  processEnv?: NodeJS.ProcessEnv;
  settings?: unknown;
  /** events tail: the checkpoint to read after (default 0). */
  since?: string;
  /** events tail: at most this many records per read (1 to 10000, default 1000). */
  limit?: string;
  /** events serve: the loopback port (0 picks a free one, default 0). */
  port?: string;
  /** events tail: keep reading new records every second. */
  follow?: boolean;
  /** events tail with follow: stop once this stream ends. */
  exitOnStdinEof?: boolean;
  /** The stream exitOnStdinEof watches (default: process.stdin). */
  stdin?: NodeJS.ReadableStream;
  /** Where events tail and export write their records (default: process.stdout, awaiting drain on backpressure). */
  write?: (text: string) => unknown;
  /** The flags of omc tasks ado (the sync with Azure DevOps). */
  ado?: AdoFlags;
}

export interface TasksResult {
  code: number;
  stdout: string;
  stderr?: string;
}

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
/** The longest text of a task the storage takes (the list tool refuses a longer one). */
const TEXT_MAX = 2000;
/** The file of the main list when a command names none, in the project directory. */
const TODO_FILE = 'TODO.md';
const SESSION_ENV = 'CLAUDE_CODE_SESSION_ID';
const NO_SESSION = 'No session: pass --session <id>, or run the command where CLAUDE_CODE_SESSION_ID is set.';
const USAGE = 'Usage: omc tasks [done|drop|start|rm <n|text> | append <text> | export [file] | import [file]]';
const EDITS = ['done', 'drop', 'start', 'rm', 'append'];

const STATUS_MARKS: Record<string, string> = {
  completed: '[x]',
  in_progress: '[>]',
  pending: '[ ]',
  abandoned: '[-]',
};
/** Any status the list does not name; the storage keeps four, so this mark is a guard, not a state. */
const UNKNOWN_MARK = '[?]';
/** The mark of a task in TODO.md, and the status a mark imports as. */
const FILE_MARKS: Record<string, string> = { pending: ' ', completed: 'x', in_progress: '~', abandoned: '-' };
const FILE_STATUS: Record<string, string> = { ' ': 'pending', x: 'completed', '~': 'in_progress', '-': 'abandoned' };

/** Main thread first, then the agents by key. */
function compareKeys(a: string, b: string): number {
  if (a === b) return 0;
  if (a === MAIN) return -1;
  if (b === MAIN) return 1;
  return a < b ? -1 : 1;
}

/** `blocked: <type>` for a task whose gate is not satisfied yet; '' otherwise. */
function gateBlock(item: TaskListItem): string {
  const gate = (item as { gate?: { type?: string; state?: string; until?: string } }).gate;
  if (gate === undefined || gate.state === 'satisfied') return '';
  // A timer whose time has come is satisfied whatever state was stored (the same comparison as `omc gate check`).
  if (gate.type === 'timer' && gate.state !== 'failed' && Date.parse(gate.until ?? '') <= Date.now()) return '';
  return `  blocked: ${gate.type}${gate.state === 'failed' ? ' (failed)' : ''}`;
}

/**
 * Runs a command that writes records: to `options.write` when given, else to stdout. Stdout holds one error listener and one drain listener for the
 * whole run: a reader that closed the pipe (EPIPE) reports it on the stream, possibly after a write that returned true. A write resolves once the
 * stream has room for the next batch (backpressure), and rejects with the stream's error once the stream has failed.
 */
function toSink<T>(options: TasksOptions, run: (write: (text: string) => unknown) => Promise<T>): Promise<T> {
  if (options.write) return run(options.write);
  const stdout = process.stdout;
  let broken: Error | null = null;
  let wake: ((error?: Error) => void) | null = null;
  const onDrain = () => wake?.();
  const onError = (error: Error) => {
    broken = error;
    wake?.(error);
  };
  stdout.on('drain', onDrain);
  stdout.on('error', onError);
  const write = (text: string): Promise<void> => {
    if (broken !== null) return Promise.reject(broken);
    if (stdout.write(text)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      wake = (error) => {
        wake = null;
        if (error) reject(error);
        else resolve();
      };
    });
  };
  return run(write).finally(() => {
    stdout.off('drain', onDrain);
    stdout.off('error', onError);
  });
}

function renderList(record: TaskListRecord): string {
  const done = record.items.filter((item: TaskListItem) => item.status === 'completed').length;
  const header = `${record.agent}  agent_type: ${record.agent_type ?? '-'}  updated: ${record.updated}  Tasks ${done}/${record.items.length} done`;
  const rows = record.items.map(
    (item, index) => `  ${index + 1}. ${STATUS_MARKS[item.status] ?? UNKNOWN_MARK} ${item.content}${gateBlock(item)}`,
  );
  return [header, ...rows].join('\n');
}

/** The fields the JSON output names, in that order. */
function jsonList(record: TaskListRecord) {
  return {
    session_id: record.session_id,
    agent: record.agent,
    agent_type: record.agent_type,
    updated: record.updated,
    updates: record.updates,
    items: record.items,
  };
}

/** The session a command works on: --session, else CLAUDE_CODE_SESSION_ID. A refusal is the result of the command. */
function sessionOf(options: TasksOptions, env: NodeJS.ProcessEnv): string | TasksResult {
  const id = options.session ?? env[SESSION_ENV]?.trim();
  if (!id) return { code: 1, stdout: NO_SESSION };
  if (listPath(id, MAIN, env) === null) return { code: 1, stdout: `Invalid session id: ${id}` };
  return id;
}

/** The task a number or a text names: a number is read as a number; a text names the one task whose content equals it. */
function taskNumber(value: string, items: TaskListItem[]): { n: number } | { refused: string } {
  if (/^\d+$/.test(value)) {
    const n = Number(value);
    return n >= 1 && n <= items.length ? { n } : { refused: `no task ${value} (list has ${items.length})` };
  }
  const found = items.flatMap((item, index) => (item.content === value ? [index + 1] : []));
  if (found.length === 0) return { refused: `no task "${value}"` };
  if (found.length > 1) return { refused: `"${value}" matches ${found.length} tasks, use its number` };
  return { n: found[0] };
}

/**
 * The input of a user edit as the list tool would take it. done, drop and start name a task by its number or text; rm replaces the
 * list without that task; append adds a new text. Refused, with the reason, when the edit names no task or cannot be made.
 */
function editInput(action: string, value: string, items: TaskListItem[]): { input: Record<string, unknown> } | { refused: string } {
  if (action === 'append') {
    return value.length > TEXT_MAX ? { refused: `the text is longer than ${TEXT_MAX} characters` } : { input: { append: [value] } };
  }
  const found = taskNumber(value, items);
  if ('refused' in found) return found;
  if (action === 'start') return { input: { start: found.n } };
  if (action === 'rm') {
    if (items.length === 1) return { refused: 'a list keeps at least one task' };
    return { input: { items: items.filter((_, index) => index !== found.n - 1) } };
  }
  return { input: { [action]: [found.n] } };
}

/** The lines of TODO.md of a list: a `## phase` heading before each run of tasks of one phase, a bare `##` before tasks without one. */
function todoText(items: TaskListItem[]): { text: string } | { refused: string } {
  const lines: string[] = [];
  let current: string | undefined;
  for (const [index, item] of items.entries()) {
    if (/[\r\n]/.test(item.content) || /[\r\n]/.test(item.phase ?? '')) {
      return { refused: `task ${index + 1} has a line break, and TODO.md keeps one line per task` };
    }
    if (item.phase !== current) {
      current = item.phase;
      lines.push(current === undefined ? '##' : `## ${current}`);
    }
    lines.push(`- [${FILE_MARKS[item.status]}] ${item.content}`);
  }
  return { text: `${lines.join('\n')}\n` };
}

/** The tasks of a TODO.md file as the list stores them, or the reason the file is refused (its line number when a line is at fault). */
function parseTodo(text: string): { items: Array<{ content: string; status: string; phase?: string }> } | { refused: string } {
  const items: Array<{ content: string; status: string; phase?: string }> = [];
  let phase: string | undefined;
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === '') continue;
    const at = `line ${index + 1}`;
    const heading = /^##(?:\s+(.*))?$/.exec(line);
    if (heading) {
      phase = (heading[1] ?? '').trim() || undefined;
      if (phase !== undefined && phase.length > PHASE_MAX) return { refused: `${at}: a phase of more than ${PHASE_MAX} characters` };
      continue;
    }
    const task = /^- \[([ x~-])\] (.*)$/.exec(line);
    if (!task) return { refused: `${at} is neither a task (- [ ] text) nor a heading (## phase)` };
    const content = task[2].trim();
    if (content === '') return { refused: `${at} has no text` };
    if (content.length > TEXT_MAX) return { refused: `${at} is longer than ${TEXT_MAX} characters` };
    items.push({ content, status: FILE_STATUS[task[1]], ...(phase !== undefined ? { phase } : {}) });
  }
  if (items.length === 0) return { refused: 'the file has no task' };
  if (items.length > ITEMS_MAX) return { refused: `the file has ${items.length} tasks, at most ${ITEMS_MAX}` };
  return { items };
}

/** Saves one edit of the user as the list tool's call of the main thread (the agent is told of it once), and prints the list. */
function saveEdit(sessionId: string, input: Record<string, unknown>, env: NodeJS.ProcessEnv, options: TasksOptions): TasksResult {
  const saved = recordListCall({ session_id: sessionId, tool_name: LIST_TOOL, tool_input: input, edited_by: 'user' }, env);
  if (!saved) return { code: 1, stdout: 'Not applied: the list could not be saved' };
  if (options.json) return { code: 0, stdout: JSON.stringify([jsonList(saved)], null, 2) };
  return { code: 0, stdout: renderList(saved) };
}

/**
 * `omc tasks done|drop|start|rm <n|text>` and `omc tasks append <text>`: an edit of the user on the main list of a session. The edit is
 * refused before it is saved when the list takes it no way; the saved list is printed as the reads print it.
 */
async function editMainList(action: string, value: string, cwd: string, env: NodeJS.ProcessEnv, options: TasksOptions): Promise<TasksResult> {
  // an agent would not be told about an edit of its list, so only the main list is edited
  if (options.agent !== undefined) return { code: 1, stdout: 'Only the main list can be edited' };
  if (env.OMC_TASK_LIST !== '1') return { code: 1, stdout: 'Not applied: OMC_TASK_LIST is not 1' };
  const sessionId = sessionOf(options, env);
  if (typeof sessionId !== 'string') return sessionId;
  const record = await readAgentList(cwd, sessionId, MAIN, env);
  if (!record) return { code: 1, stdout: `Not applied: no task list in session ${sessionId}` };

  const edit = editInput(action, value, record.items);
  if ('refused' in edit) return { code: 1, stdout: `Not applied: ${edit.refused}` };
  const reason = updateRejection(record.items, edit.input);
  if (reason !== null) return { code: 1, stdout: `Not applied: ${reason}` };
  return saveEdit(sessionId, edit.input, env, options);
}

/** `omc tasks import [file]`: the main list becomes the tasks of TODO.md (default: TODO.md in the project directory). */
async function importMainList(value: string, cwd: string, env: NodeJS.ProcessEnv, options: TasksOptions): Promise<TasksResult> {
  if (options.agent !== undefined) return { code: 1, stdout: 'Only the main list can be edited' };
  if (env.OMC_TASK_LIST !== '1') return { code: 1, stdout: 'Not applied: OMC_TASK_LIST is not 1' };
  const sessionId = sessionOf(options, env);
  if (typeof sessionId !== 'string') return sessionId;
  const path = resolve(cwd, value || TODO_FILE);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { code: 1, stdout: `Not applied: cannot read ${path}` };
  }
  const parsed = parseTodo(text);
  if ('refused' in parsed) return { code: 1, stdout: `Not applied: ${parsed.refused}` };
  return saveEdit(sessionId, { items: parsed.items }, env, options);
}

/** `omc tasks export [file]`: the main list written to TODO.md (default: TODO.md in the project directory). */
async function exportMainList(value: string, cwd: string, env: NodeJS.ProcessEnv, options: TasksOptions): Promise<TasksResult> {
  if (options.agent !== undefined) return { code: 1, stdout: 'Only the main list can be exported' };
  if (env.OMC_TASK_LIST !== '1') return { code: 1, stdout: 'Not exported: OMC_TASK_LIST is not 1' };
  const sessionId = sessionOf(options, env);
  if (typeof sessionId !== 'string') return sessionId;
  const record = await readAgentList(cwd, sessionId, MAIN, env);
  if (!record) return { code: 1, stdout: `Not exported: no task list in session ${sessionId}` };
  const todo = todoText(record.items);
  if ('refused' in todo) return { code: 1, stdout: `Not exported: ${todo.refused}` };
  const path = resolve(cwd, value || TODO_FILE);
  try {
    if (!options.force && existsSync(path) && 'refused' in parseTodo(readFileSync(path, 'utf8'))) {
      return { code: 1, stdout: `Not exported: ${path} is not in OMC list format; pass --force to overwrite it` };
    }
    writeFileSync(path, todo.text);
  } catch {
    return { code: 1, stdout: `Not exported: cannot write ${path}` };
  }
  return { code: 0, stdout: `Exported ${record.items.length} tasks to ${path}` };
}

/** With no words, prints the task lists of one session as text or JSON. With a word, runs the edit, import or export it names. */
export async function tasksCommand(argv: string[], options: TasksOptions = {}): Promise<TasksResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = taskListEnv(cwd, options.processEnv ?? process.env, options.settings);
  if (argv.length === 0) return listLists(options, cwd, env);

  const [action, ...words] = argv;
  const value = words.join(' ').trim();
  if (action === 'events') return eventsCommand(words, cwd, env, options);
  if (action === 'ado') return adoCommand(words, { env, flags: options.ado ?? {}, agent: options.agent, session: () => sessionOf(options, env) });
  if (action === 'export') return exportMainList(value, cwd, env, options);
  if (action === 'import') return importMainList(value, cwd, env, options);
  if (EDITS.includes(action) && value !== '') return editMainList(action, value, cwd, env, options);
  return { code: 1, stdout: USAGE };
}

const EVENTS_USAGE = 'Usage: omc tasks events [tail [--since N] [--limit N] [--follow] [--exit-on-stdin-eof] | export [file] | prune | serve [--port N]]';
const FOLLOW_MS = 1000;
const LIMIT_DEFAULT = 1000;
const LIMIT_MAX = 10000;

/** A number option in its range, or the fallback when the option is absent; null when it is not a number in range. */
function numberOption(value: string | undefined, fallback: number, min: number, max: number): number | null {
  if (value === undefined) return fallback;
  if (!/^\d{1,15}$/.test(value)) return null;
  const n = Number(value);
  return n >= min && n <= max ? n : null;
}

/** The refusal of a checkpoint below the retained window: code 2 and the window as one JSON line on stderr. */
const windowRefused = (window: { since: number; floor: number | null; head: number }): TasksResult => ({
  code: 2,
  stdout: '',
  stderr: JSON.stringify({ code: 'events_journal_truncated', since: window.since, floor: window.floor, head: window.head }),
});

/** The refusal of a record missing from the middle of the journal: code 2 and its number on stderr. */
const holeRefused = (seq: number): TasksResult => ({ code: 2, stdout: '', stderr: JSON.stringify({ code: 'events_journal_hole', seq }) });

/** `omc tasks events tail|export|prune`: the event journal of the task lists (opt-in: OMC_TASK_JOURNAL=1). */
async function eventsCommand(words: string[], cwd: string, env: NodeJS.ProcessEnv, options: TasksOptions): Promise<TasksResult> {
  const [sub, ...rest] = words;
  if (sub !== 'tail' && sub !== 'export' && sub !== 'prune' && sub !== 'serve') return { code: 1, stdout: EVENTS_USAGE };
  if (env.OMC_TASK_JOURNAL !== '1') return { code: 1, stdout: '', stderr: JSON.stringify({ code: 'events_journal_disabled' }) };
  if (sub === 'serve') return serveJournal(options, env);
  if (sub === 'prune') return { code: 0, stdout: `Pruned ${pruneJournal(env)} records` };
  if (sub === 'export') {
    const since = numberOption(options.since, 0, 0, Number.MAX_SAFE_INTEGER);
    if (since === null) return { code: 1, stdout: EVENTS_USAGE };
    return toSink(options, (write) => exportJournal(rest.join(' ').trim(), cwd, env, since, write));
  }
  return tailJournal(options, env);
}

/** `omc tasks events serve`: the journal on 127.0.0.1 until the process gets SIGINT or SIGTERM. The address it listens on is printed first. */
async function serveJournal(options: TasksOptions, env: NodeJS.ProcessEnv): Promise<TasksResult> {
  const port = numberOption(options.port, 0, 0, 65535);
  if (port === null) return { code: 1, stdout: EVENTS_USAGE };
  let server: Awaited<ReturnType<typeof startTaskEventsServer>>;
  try {
    server = await startTaskEventsServer({ env, port });
  } catch (error) {
    return { code: 1, stdout: '', stderr: `Not served: ${error instanceof Error ? error.message : String(error)}` };
  }
  const write = options.write ?? ((text: string) => { process.stdout.write(text); });
  write(`Listening on http://${server.host}:${server.port}\n`);
  await new Promise<void>((resolve) => {
    const stop = () => { void server.close().then(resolve); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  return { code: 0, stdout: '' };
}

/** The records after the checkpoint, oldest first. --follow keeps reading once a second, until stdin ends when --exit-on-stdin-eof is set. */
async function tailJournal(options: TasksOptions, env: NodeJS.ProcessEnv): Promise<TasksResult> {
  const since = numberOption(options.since, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = numberOption(options.limit, LIMIT_DEFAULT, 1, LIMIT_MAX);
  if (since === null || limit === null) return { code: 1, stdout: EVENTS_USAGE };
  return toSink(options, (write) => followRecords(since, limit, options, env, write));
}

async function followRecords(since: number, limit: number, options: TasksOptions, env: NodeJS.ProcessEnv, write: (text: string) => unknown): Promise<TasksResult> {
  // Stdin is watched only by a follow run that asked to stop at its end. Every exit below releases it (listener removed,
  // stream paused), so a returned command never keeps the process alive on an open pipe or terminal.
  const stdin = options.follow && options.exitOnStdinEof ? (options.stdin ?? process.stdin) : null;
  let stdinEnded = false;
  const onEnd = () => { stdinEnded = true; };
  if (stdin) {
    stdin.on('end', onEnd);
    stdin.resume();
  }
  try {
    let cursor = since;
    for (;;) {
      const batch = readJournal(cursor, limit, env);
      if (batch.truncated) return windowRefused(batch);
      try {
        for (const record of batch.records) await write(`${JSON.stringify(record)}\n`);
      } catch (error) {
        // A reader that closed the pipe (`| head -n 1`) ends the output; that is not a failure of the command.
        if ((error as NodeJS.ErrnoException | undefined)?.code === 'EPIPE') return { code: 0, stdout: '' };
        throw error;
      }
      if (batch.records.length > 0) cursor = batch.records[batch.records.length - 1].seq;
      if (batch.hole !== undefined) return holeRefused(batch.hole);
      if (!options.follow || stdinEnded) return { code: 0, stdout: '' };
      // A batch that filled the limit may have more behind it: the next read is at once. Only a short batch waits for the next change.
      if (batch.records.length < limit) await new Promise((resolve) => setTimeout(resolve, FOLLOW_MS));
    }
  } finally {
    if (stdin) {
      stdin.removeListener('end', onEnd);
      stdin.pause();
    }
  }
}

/** Records read per batch by export: the journal is never held whole. */
const EXPORT_BATCH = 1000;

/**
 * The whole journal as JSON lines, batch by batch: to stdout (written as it is read), or to the file named, which is written under a temporary
 * name and renamed once the whole journal is read. A journal whose start is pruned, or that holds a record that cannot be read, is refused as
 * tail refuses it: nothing is handed over as whole that is not.
 */
async function exportJournal(value: string, cwd: string, env: NodeJS.ProcessEnv, since: number, write: (text: string) => unknown): Promise<TasksResult> {
  const path = value === '' ? null : resolve(cwd, value);
  const temporary = path === null ? null : `${path}.${randomBytes(6).toString('hex')}.tmp`;
  const refuse = (result: TasksResult): TasksResult => {
    if (temporary !== null) rmSync(temporary, { force: true });
    return result;
  };
  let count = 0;
  let cursor = since;
  try {
    if (temporary !== null) writeFileSync(temporary, '');
    for (;;) {
      const batch = readJournal(cursor, EXPORT_BATCH, env);
      if (batch.truncated) return refuse(windowRefused(batch));
      if (batch.hole !== undefined) return refuse(holeRefused(batch.hole));
      if (batch.records.length === 0) break;
      const text = batch.records.map((record) => `${JSON.stringify(record)}\n`).join('');
      if (temporary !== null) appendFileSync(temporary, text);
      else await write(text);
      count += batch.records.length;
      cursor = batch.records[batch.records.length - 1].seq;
    }
  } catch (error) {
    // A reader that closed the pipe ends the export with code 0, as tail does; the temporary file is removed.
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'EPIPE') return refuse({ code: 0, stdout: '' });
    return refuse({ code: 1, stdout: '', stderr: `Not exported: ${error instanceof Error ? error.message : String(error)}` });
  }
  if (path === null || temporary === null) return { code: 0, stdout: '' };
  try {
    renameSync(temporary, path);
  } catch {
    return refuse({ code: 1, stdout: `Not exported: cannot write ${path}` });
  }
  return { code: 0, stdout: `Exported ${count} records to ${path}` };
}

async function listLists(options: TasksOptions, cwd: string, env: NodeJS.ProcessEnv): Promise<TasksResult> {
  const sessionId = sessionOf(options, env);
  if (typeof sessionId !== 'string') return sessionId;

  const records: TaskListRecord[] = [];
  const keys = (await listSessionKeys(sessionId, env))
    .filter((key) => options.agent === undefined || key === options.agent)
    .sort(compareKeys);
  for (const key of keys) {
    const record = await readAgentList(cwd, sessionId, key, env);
    if (record) records.push(record);
  }

  if (options.json) return { code: 0, stdout: JSON.stringify(records.map(jsonList), null, 2) };
  if (records.length === 0) {
    const off = env.OMC_TASK_LIST === '1' ? '' : ' (OMC_TASK_LIST is not 1, so no list is read)';
    return { code: 0, stdout: `(no task lists)${off}` };
  }
  return { code: 0, stdout: records.map(renderList).join('\n\n') };
}
