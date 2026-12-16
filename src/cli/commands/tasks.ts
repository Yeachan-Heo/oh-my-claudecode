/**
 * `omc tasks` - the task lists of the agents of a session, as the hooks saved them (opt-in: OMC_TASK_LIST=1), and the edits of the user on
 * the main list (done, drop, append). The list directory comes from taskListEnv, so a value set only in the env block of settings.json is found too.
 */
import { MAIN, listPath, recordListCall, updateRejection } from '../../../scripts/lib/jev-task-list.mjs';
import type { TaskListItem, TaskListRecord } from '../../../scripts/lib/jev-task-list.mjs';
import {
  listSessionKeys,
  newestListSession,
  readAgentList,
  taskListEnv,
} from '../../lib/task-list-read.js';

export interface TasksOptions {
  session?: string;
  agent?: string;
  json?: boolean;
  cwd?: string;
  processEnv?: NodeJS.ProcessEnv;
  settings?: unknown;
}

export interface TasksResult {
  code: number;
  stdout: string;
}

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
/** The longest text of a task the storage takes (the list tool refuses a longer one). */
const TEXT_MAX = 2000;
const USAGE = 'Usage: omc tasks [done <n|text> | drop <n|text> | append <text>]';

const STATUS_MARKS: Record<string, string> = {
  completed: '[x]',
  in_progress: '[>]',
  pending: '[ ]',
  abandoned: '[-]',
};
/** Any status the list does not name; the storage keeps four, so this mark is a guard, not a state. */
const UNKNOWN_MARK = '[?]';

/** Main thread first, then the agents by key. */
function compareKeys(a: string, b: string): number {
  if (a === b) return 0;
  if (a === MAIN) return -1;
  if (b === MAIN) return 1;
  return a < b ? -1 : 1;
}

function renderList(record: TaskListRecord): string {
  const done = record.items.filter((item: TaskListItem) => item.status === 'completed').length;
  const header = `${record.agent}  agent_type: ${record.agent_type ?? '-'}  updated: ${record.updated}  Tasks ${done}/${record.items.length} done`;
  const rows = record.items.map(
    (item, index) => `  ${index + 1}. ${STATUS_MARKS[item.status] ?? UNKNOWN_MARK} ${item.content}`,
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

/**
 * The input of a user edit as the list tool would take it: done and drop name a task by its number, append a new text. A task text
 * names the task it equals; a number is read as a number. Refused, with the reason, when it names no task or several.
 */
function editInput(action: 'done' | 'drop' | 'append', value: string, items: TaskListItem[]): { input: Record<string, unknown> } | { refused: string } {
  if (action === 'append') {
    return value.length > TEXT_MAX ? { refused: `the text is longer than ${TEXT_MAX} characters` } : { input: { append: [value] } };
  }
  let n: number;
  if (/^\d+$/.test(value)) {
    n = Number(value);
    if (n < 1 || n > items.length) return { refused: `no task ${value} (list has ${items.length})` };
  } else {
    const found = items.flatMap((item, index) => (item.content === value ? [index + 1] : []));
    if (found.length === 0) return { refused: `no task "${value}"` };
    if (found.length > 1) return { refused: `"${value}" matches ${found.length} tasks, use its number` };
    n = found[0];
  }
  return { input: { [action]: [n] } };
}

/**
 * `omc tasks done|drop <n|text>` and `omc tasks append <text>`: an edit of the user on the main list of a session (--session, or the
 * newest session with a list). The edit is refused before it is saved when the list takes it no way; the saved list is printed as the reads print it.
 */
async function editMainList(argv: string[], cwd: string, env: NodeJS.ProcessEnv, options: TasksOptions): Promise<TasksResult> {
  const [action, ...words] = argv;
  const value = words.join(' ').trim();
  if ((action !== 'done' && action !== 'drop' && action !== 'append') || value === '') return { code: 1, stdout: USAGE };
  // an agent would not be told about an edit of its list, so only the main list is edited
  if (options.agent !== undefined) return { code: 1, stdout: 'Only the main list can be edited' };
  if (env.OMC_TASK_LIST !== '1') return { code: 1, stdout: 'Not applied: OMC_TASK_LIST is not 1' };

  let sessionId: string | null;
  if (options.session !== undefined) {
    if (listPath(options.session, MAIN, env) === null) return { code: 1, stdout: `Invalid session id: ${options.session}` };
    sessionId = options.session;
  } else {
    sessionId = await newestListSession(env);
  }
  if (sessionId === null) return { code: 1, stdout: 'Not applied: no task list' };
  const record = await readAgentList(cwd, sessionId, MAIN, env);
  if (!record) return { code: 1, stdout: `Not applied: no task list in session ${sessionId}` };

  const edit = editInput(action, value, record.items);
  if ('refused' in edit) return { code: 1, stdout: `Not applied: ${edit.refused}` };
  const reason = updateRejection(record.items, edit.input);
  if (reason !== null) return { code: 1, stdout: `Not applied: ${reason}` };
  const saved = recordListCall({ session_id: sessionId, tool_name: LIST_TOOL, tool_input: edit.input, edited_by: 'user' }, env);
  if (!saved) return { code: 1, stdout: 'Not applied: the list could not be saved' };
  if (options.json) return { code: 0, stdout: JSON.stringify([jsonList(saved)], null, 2) };
  return { code: 0, stdout: renderList(saved) };
}

/**
 * With no words, prints the task lists of one session (--session, or the newest session with a list) as text or JSON.
 * With `done`, `drop` or `append` and their value, edits the main list of that session (see editMainList).
 */
export async function tasksCommand(argv: string[], options: TasksOptions = {}): Promise<TasksResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = taskListEnv(cwd, options.processEnv ?? process.env, options.settings);
  if (argv.length > 0) return editMainList(argv, cwd, env, options);

  let sessionId: string | null;
  if (options.session !== undefined) {
    if (listPath(options.session, MAIN, env) === null) {
      return { code: 1, stdout: `Invalid session id: ${options.session}` };
    }
    sessionId = options.session;
  } else {
    sessionId = await newestListSession(env);
  }

  const records: TaskListRecord[] = [];
  if (sessionId !== null) {
    const keys = (await listSessionKeys(sessionId, env))
      .filter((key) => options.agent === undefined || key === options.agent)
      .sort(compareKeys);
    for (const key of keys) {
      const record = await readAgentList(cwd, sessionId, key, env);
      if (record) records.push(record);
    }
  }

  if (options.json) return { code: 0, stdout: JSON.stringify(records.map(jsonList), null, 2) };
  if (records.length === 0) {
    const off = env.OMC_TASK_LIST === '1' ? '' : ' (OMC_TASK_LIST is not 1, so no list is read)';
    return { code: 0, stdout: `(no task lists)${off}` };
  }
  return { code: 0, stdout: records.map(renderList).join('\n\n') };
}
