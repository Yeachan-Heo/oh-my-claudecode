/** Types of jev-task-list.mjs (the TypeScript sources import it). */

/** One item of a list: a task of a list tool, TodoWrite or TaskCreate. `id` is set for a task made by TaskCreate. */
export interface TaskListItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'abandoned';
  note?: string;
  /** The group the task belongs to (the heading of TODO.md); set only by the task list tool. */
  phase?: string;
  id?: string;
  /** The event the task waits for; `state` is set only by `omc gate check --tasks`. */
  gate?: TaskListGate;
}

/** The gate of a task: a timer until a time, a GitHub Actions run, or a pull request. */
export type TaskListGate =
  | { type: 'timer'; until: string; state?: 'satisfied' | 'open' | 'failed' }
  | { type: 'gh_run'; id: string; state?: 'satisfied' | 'open' | 'failed' }
  | { type: 'gh_pr'; number: number; state?: 'satisfied' | 'open' | 'failed' };

/** The list of one agent as the reader returns it. */
export interface TaskListRecord {
  v: number;
  session_id: string;
  agent: string;
  agent_type: string | null;
  tool: string;
  tool_use_id: string | null;
  prompt_id: string | null;
  updated: string;
  updates: number;
  items: TaskListItem[];
  dropped?: number;
  replaced?: boolean;
  folded?: string[];
  /** The last edit of the user (omc tasks): when it was made. */
  user_edit?: { ts: string };
}

/** The fields of a PostToolUse input that the storage reads. */
export interface TaskListCallInput {
  session_id: string;
  tool_name: string;
  tool_input?: unknown;
  tool_response?: unknown;
  tool_use_id?: string;
  agent_id?: string;
  agent_type?: string;
  prompt_id?: string;
  /** 'user' for a list call the user made through omc tasks; no agent_id then, so the list is the main thread's. */
  edited_by?: 'user';
}

/** Matches the list tool name, with or without the plugin prefix. */
export const LIST_TOOL_RE: RegExp;
/** The key of the main thread's list. */
export const MAIN: 'main';
/** The most tasks a list holds. */
export const ITEMS_MAX: number;
/** The most characters of a phase. */
export const PHASE_MAX: number;

/** The file key of the agent that made a call: MAIN without an agent_id. */
export function agentKey(data: { agent_id?: unknown } | null | undefined): string;
/** The directory of the lists: OMC_TASK_LIST_LOG_DIR, or the user's state directory. */
export function taskListLogDir(env?: NodeJS.ProcessEnv): string;
/** The directory of the lists under the log directory. */
export function listsDir(env?: NodeJS.ProcessEnv): string;
/** The file of the list of one agent in a session, or null for an unsafe session id or key. */
export function listPath(sessionId: string, key: string, env?: NodeJS.ProcessEnv): string | null;
/** The environment the hooks hand to the storage: the log directory is the state root's task-list directory unless one is set. */
export function hookEnv(data: { cwd?: unknown } | null | undefined, env?: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv>;
/** Saves one list call; the folded list of the agent, or null when the call is not a list call of that agent. */
export function recordListCall(data: TaskListCallInput, env?: NodeJS.ProcessEnv, now?: number): TaskListRecord | null;
/** The list of one agent with the events not yet folded; null without a list. */
export function readList(sessionId: string, key: string, env?: NodeJS.ProcessEnv): TaskListRecord | null;
/** The list of a list file (no lock, no write): its fold with the events not yet folded; null without a list. */
export function readListFile(path: string, env?: NodeJS.ProcessEnv): TaskListRecord | null;
/** Sets the gate state of the gated items of a list file under its lock; true when the file was written. */
export function setGateStates(path: string, stateOf: (gate: TaskListGate) => TaskListGate['state'] | undefined, env?: NodeJS.ProcessEnv): boolean;
export function skipped(eventToken: string, env?: NodeJS.ProcessEnv): boolean;
/** Why the task list tool's call is refused by the list it meets, or null when the list takes it. */
export function updateRejection(items: TaskListItem[], input: unknown): string | null;
/** The text the list keeps for a text: trimmed, masked and cut as the list saves it. */
export function listTextOf(text: string): string;
/** The items of the list after one call, or null when the call is not taken: another tool, a refused list call, or a broken file the call does not replace. */
export function nextList(record: { items?: unknown } | null, data: Partial<TaskListCallInput>, env?: NodeJS.ProcessEnv, broken?: boolean): TaskListItem[] | null;

/** One record of the event journal: the list after one published fold, and the operation of the last call that fold took in. */
export interface JournalRecord {
  v: number;
  seq: number;
  ts: string;
  session_id: string;
  agent: string;
  op: 'replace' | 'start' | 'done' | 'drop' | 'advance' | 'create' | 'update' | 'complete';
  tool: string;
  items: TaskListItem[];
}

/** The records after a checkpoint. truncated: the checkpoint is below the retained window, and records is then empty. */
export interface JournalRead {
  truncated: boolean;
  since: number;
  /** The oldest number on disk; null when the records were read in order without a listing. */
  floor: number | null;
  head: number;
  records: JournalRecord[];
  /** The number of a listed record that cannot be read, or a number missing at or below head: after the returned records the batch stops before it. */
  hole?: number;
}

/** Written when OMC_TASK_JOURNAL=1 and OMC_TASK_LIST=1: whether the journal of list changes is on. */
export function journalOn(env?: NodeJS.ProcessEnv): boolean;
/** The directory of the journal under the log directory. */
export function journalDir(env?: NodeJS.ProcessEnv): string;
/** The records after a checkpoint, oldest first, at most limit. */
export function readJournal(since: number, limit: number, env?: NodeJS.ProcessEnv): JournalRead;

export function journalHead(env?: NodeJS.ProcessEnv): number;
/** Removes the records no retention floor protects; the number removed. */
export function pruneJournal(env?: NodeJS.ProcessEnv, now?: number): number;
/** Every this many records, a prune runs. */
export const JOURNAL_PRUNE_EVERY: number;
