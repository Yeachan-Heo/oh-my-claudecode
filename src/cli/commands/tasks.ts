/**
 * `omc tasks` - the task lists of the agents of a session, as the hooks saved them (opt-in: OMC_TASK_LIST=1).
 * The list directory comes from taskListEnv, so a value set only in the env block of settings.json is found too.
 */
import { MAIN, listPath } from '../../../scripts/lib/jev-task-list.mjs';
import type { TaskListItem, TaskListRecord } from '../../../scripts/lib/jev-task-list.mjs';
import {
  listSessionKeys,
  newestListSession,
  readAgentList,
  taskListEnv,
} from '../../lib/task-list-read.js';

export interface TasksArgs {
  session?: string;
  agent?: string;
  json?: boolean;
}

export interface TasksOptions {
  cwd?: string;
  processEnv?: NodeJS.ProcessEnv;
  settings?: unknown;
}

export interface TasksResult {
  code: number;
  stdout: string;
}

const STATUS_MARKS: Record<string, string> = {
  completed: '[x]',
  in_progress: '[>]',
  pending: '[ ]',
};
/** Any status the list does not name; the reader stores three, so this mark is a guard, not a state. */
const UNKNOWN_MARK = '[-]';

/** Main thread first, then the agents by key. */
function compareKeys(a: string, b: string): number {
  if (a === b) return 0;
  if (a === MAIN) return -1;
  if (b === MAIN) return 1;
  return a < b ? -1 : 1;
}

/** `blocked: <type>` for a task whose gate is not satisfied yet; '' otherwise. */
function gateBlock(item: TaskListItem): string {
  const gate = (item as { gate?: { type?: string; state?: string } }).gate;
  return gate !== undefined && gate.state !== 'satisfied' ? `  blocked: ${gate.type}` : '';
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

/** Prints the task lists of one session (--session, or the newest session with a list) as text or JSON. */
export async function tasksCommand(args: TasksArgs, options: TasksOptions = {}): Promise<TasksResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = taskListEnv(cwd, options.processEnv ?? process.env, options.settings);

  let sessionId: string | null;
  if (args.session !== undefined) {
    if (listPath(args.session, MAIN, env) === null) {
      return { code: 1, stdout: `Invalid session id: ${args.session}` };
    }
    sessionId = args.session;
  } else {
    sessionId = await newestListSession(env);
  }

  const records: TaskListRecord[] = [];
  if (sessionId !== null) {
    const keys = (await listSessionKeys(sessionId, env))
      .filter((key) => args.agent === undefined || key === args.agent)
      .sort(compareKeys);
    for (const key of keys) {
      const record = await readAgentList(cwd, sessionId, key, env);
      if (record) records.push(record);
    }
  }

  if (args.json) return { code: 0, stdout: JSON.stringify(records.map(jsonList), null, 2) };
  if (records.length === 0) {
    const off = env.OMC_TASK_LIST === '1' ? '' : ' (OMC_TASK_LIST is not 1, so no list is read)';
    return { code: 0, stdout: `(no task lists)${off}` };
  }
  return { code: 0, stdout: records.map(renderList).join('\n\n') };
}
