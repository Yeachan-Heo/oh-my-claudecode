import type { TodoItem } from '../hud/types.js';
import type { TaskListItem, TaskListRecord } from '../../scripts/lib/jev-task-list.mjs';
/**
 * The environment the list library reads. The list names, the journal switch and the journal retention values come from the
 * process environment and, when that leaves them empty, from the env block of `settings` (default: settings.json of the
 * Claude Code configuration directory; null when there is no settings file), the same block the hooks get from Claude Code.
 * Without a log directory it is the task-list directory of the project's state root, the directory the hooks use (hookEnv).
 * Unlike jevEnvironment this keeps only the names in LIST_ENV_NAMES.
 */
export declare function taskListEnv(cwd: string, processEnv?: NodeJS.ProcessEnv, settings?: unknown): NodeJS.ProcessEnv;
/**
 * The list of one agent in a session, or null when the switch is off or there is no list. Nothing is imported or read
 * while the switch is off.
 */
export declare function readAgentList(cwd: string, sessionId: string, key?: string, env?: NodeJS.ProcessEnv): Promise<TaskListRecord | null>;
/** The keys of the lists of a session: the names of its `.json` list files without the extension (main and one per agent). */
export declare function listSessionKeys(sessionId: string, env: NodeJS.ProcessEnv): Promise<string[]>;
/** The session whose list file was modified last, or null when no session has a list. */
export declare function newestListSession(env: NodeJS.ProcessEnv): Promise<string | null>;
/**
 * The open items of a list. An item without a task id is open when its status says pending or in progress: the list is
 * the truth for it. An item with a task id (made by TaskCreate) is open only while the task store has that task
 * incomplete, because a TaskUpdate from another agent does not reach the list.
 */
export declare function openListItems(record: {
    items: readonly TaskListItem[];
} | null, sessionId: string): TaskListItem[];
/**
 * The todos the HUD shows. The transcript's todos come first; only when it has none does the HUD show the list of the main
 * thread (the switch is checked in readAgentList).
 */
export declare function hudTodos(transcriptTodos: TodoItem[], cwd: string, sessionId: string | null, settings: unknown, processEnv?: NodeJS.ProcessEnv): Promise<TodoItem[]>;
