/**
 * Reader of the task list of an agent for the HUD. The hooks write the list (scripts/lib/jev-task-list.mjs); this module
 * reads it through the same library and the same log directory, so the HUD and the hooks agree on where it is.
 * Opt-in: nothing is read unless OMC_TASK_LIST is 1 (process environment, or the env block of settings.json).
 */
import { readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkIncompleteTasks } from '../hooks/todo-continuation/index.js';
import { readRegularFile } from '../../scripts/lib/regular-file.mjs';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { getOmcRoot, resolveSessionStateAnchor } from './worktree-paths.js';
/** The key of the main thread's list (MAIN in the library). */
const MAIN_KEY = 'main';
const LIST_ENV_NAMES = [
    'OMC_TASK_LIST',
    'OMC_TASK_LIST_LOG_DIR',
    'OMC_TASK_JOURNAL',
    'OMC_TASK_JOURNAL_RETAIN_ROWS',
    'OMC_TASK_JOURNAL_RETAIN_DAYS',
];
// The library is imported only where it is used, so the HUD loads it for users who opted in and nobody else.
const listLibrary = () => import('../../scripts/lib/jev-task-list.mjs');
function readSettingsObject() {
    try {
        return JSON.parse(readRegularFile(join(getClaudeConfigDir(), 'settings.json')));
    }
    catch {
        return null;
    }
}
function settingsEnvBlock(settings) {
    const block = settings !== null && typeof settings === 'object' ? settings.env : undefined;
    return block !== null && typeof block === 'object' && !Array.isArray(block) ? block : {};
}
/** The names of the `.json` regular files in a directory (a list file of an agent is one, named by its key). */
function jsonFileNames(dir) {
    try {
        return readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
            .map((entry) => entry.name);
    }
    catch {
        return [];
    }
}
/**
 * The environment the list library reads. The list names, the journal switch and the journal retention values come from the
 * process environment and, when that leaves them empty, from the env block of `settings` (default: settings.json of the
 * Claude Code configuration directory; null when there is no settings file), the same block the hooks get from Claude Code.
 * Without a log directory it is the task-list directory of the project's state root, the directory the hooks use (hookEnv).
 * Unlike jevEnvironment this keeps only the names in LIST_ENV_NAMES.
 */
export function taskListEnv(cwd, processEnv = process.env, settings) {
    const block = settingsEnvBlock(settings === undefined ? readSettingsObject() : settings);
    const env = { ...processEnv };
    for (const name of LIST_ENV_NAMES) {
        const value = block[name];
        if (!env[name] && (typeof value === 'string' || typeof value === 'number'))
            env[name] = String(value);
    }
    if (!env.OMC_TASK_LIST_LOG_DIR) {
        env.OMC_TASK_LIST_LOG_DIR = join(getOmcRoot(resolveSessionStateAnchor(cwd, env), env), 'state', 'task-list');
    }
    return env;
}
/**
 * The list of one agent in a session, or null when the switch is off or there is no list. Nothing is imported or read
 * while the switch is off.
 */
export async function readAgentList(cwd, sessionId, key = MAIN_KEY, env = taskListEnv(cwd)) {
    if (env.OMC_TASK_LIST !== '1')
        return null;
    const library = await listLibrary();
    return library.readList(sessionId, key, env);
}
/** The keys of the lists of a session: the names of its `.json` list files without the extension (main and one per agent). */
export async function listSessionKeys(sessionId, env) {
    const library = await listLibrary();
    const path = library.listPath(sessionId, library.MAIN, env);
    if (!path)
        return [];
    return jsonFileNames(dirname(path)).map((name) => name.slice(0, -'.json'.length));
}
/** The session whose list file was modified last, or null when no session has a list. */
export async function newestListSession(env) {
    const library = await listLibrary();
    let newest = null;
    let sessions;
    try {
        sessions = readdirSync(library.listsDir(env), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
    }
    catch {
        return null;
    }
    for (const sessionId of sessions) {
        const path = library.listPath(sessionId, library.MAIN, env);
        if (!path)
            continue;
        const dir = dirname(path);
        for (const name of jsonFileNames(dir)) {
            let mtimeMs;
            try {
                mtimeMs = statSync(join(dir, name)).mtimeMs;
            }
            catch {
                continue; // removed since it was listed
            }
            if (!newest || mtimeMs > newest.mtimeMs)
                newest = { sessionId, mtimeMs };
        }
    }
    return newest?.sessionId ?? null;
}
/**
 * The open items of a list. An item without a task id is open when its status says pending or in progress: the list is
 * the truth for it. An item with a task id (made by TaskCreate) is open only while the task store has that task
 * incomplete, because a TaskUpdate from another agent does not reach the list.
 */
export function openListItems(record, sessionId) {
    const items = record?.items ?? [];
    const openTaskIds = new Set(items.some((item) => item.id !== undefined)
        ? checkIncompleteTasks(sessionId).tasks.map((task) => task.id)
        : []);
    return items.filter((item) => item.id === undefined ? item.status === 'pending' || item.status === 'in_progress' : openTaskIds.has(item.id));
}
/**
 * The todos the HUD shows. The transcript's todos come first; only when it has none does the HUD show the list of the main
 * thread (the switch is checked in readAgentList).
 */
export async function hudTodos(transcriptTodos, cwd, sessionId, settings, processEnv = process.env) {
    if (transcriptTodos.length > 0 || !sessionId)
        return transcriptTodos;
    const record = await readAgentList(cwd, sessionId, MAIN_KEY, taskListEnv(cwd, processEnv, settings));
    return (record?.items ?? []).map((item) => ({ content: item.content, status: item.status }));
}
