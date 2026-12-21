/**
 * Reader of the task list of an agent for the HUD. The hooks write the list (scripts/lib/jev-task-list.mjs); this module
 * reads it through the same library and the same log directory, so the HUD and the hooks agree on where it is.
 * Opt-in: nothing is read unless OMC_TASK_LIST is 1 (process environment, or the env block of settings.json).
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { checkIncompleteTasks } from '../hooks/todo-continuation/index.js';
import type { TodoItem } from '../hud/types.js';
import { readRegularFile } from '../../scripts/lib/regular-file.mjs';
import type { TaskListItem, TaskListRecord } from '../../scripts/lib/jev-task-list.mjs';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { findWorkspaceRoot, getGitTopLevel, getOmcRoot, getWorktreeRoot, isSensitiveStateLocation } from './worktree-paths.js';

/** The key of the main thread's list (MAIN in the library). */
const MAIN_KEY = 'main';
const LIST_ENV_NAMES = ['OMC_TASK_LIST', 'OMC_TASK_LIST_LOG_DIR'] as const;

// The library is imported only where it is used, so the HUD loads it for users who opted in and nobody else.
const listLibrary = () => import('../../scripts/lib/jev-task-list.mjs');

function readSettingsObject(): unknown {
  try {
    return JSON.parse(readRegularFile(join(getClaudeConfigDir(), 'settings.json')));
  } catch {
    return null;
  }
}

function settingsEnvBlock(settings: unknown): Record<string, unknown> {
  const block = settings !== null && typeof settings === 'object' ? (settings as { env?: unknown }).env : undefined;
  return block !== null && typeof block === 'object' && !Array.isArray(block) ? (block as Record<string, unknown>) : {};
}

/** The names of the `.json` regular files in a directory (a list file of an agent is one, named by its key). */
function jsonFileNames(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function resolveTaskListAnchor(cwd: string, env: NodeJS.ProcessEnv): string {
  const workspaceRoot = findWorkspaceRoot(cwd, env);
  if (workspaceRoot && (env.OMC_STATE_DIR || !isSensitiveStateLocation(workspaceRoot))) return workspaceRoot;
  const resolveRoot = env.OMC_STATE_DIR ? getGitTopLevel : getWorktreeRoot;
  return resolveRoot(cwd) ?? cwd;
}

const taskListCwdByEnv = new WeakMap<NodeJS.ProcessEnv, string>();

function legacyTaskListLogDir(cwd: string, env: NodeJS.ProcessEnv): string | null {
  const rawDirectory = resolve(cwd);
  const anchor = resolveTaskListAnchor(cwd, env);
  if (rawDirectory === anchor) return null;
  const legacyLogDir = join(getOmcRoot(rawDirectory, env), 'state', 'task-list');
  const normalizedLogDir = join(getOmcRoot(anchor, env), 'state', 'task-list');
  return resolve(legacyLogDir) === resolve(normalizedLogDir) ? null : legacyLogDir;
}

/**
 * Copy legacy snapshots that have no journal beside them. A snapshot with a
 * pending `.events` folder is migrated asynchronously through `readList`, so
 * the journal's settled-event checks decide whether each event still applies.
 * The journal itself is never copied into a normalized tree that may already
 * hold a newer snapshot.
 */
function copyLegacySnapshots(sourceDir: string, targetDir: string): void {
  let entries;
  try {
    entries = readdirSync(sourceDir, { withFileTypes: true });
    mkdirSync(targetDir, { recursive: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name.endsWith('.events')) continue;
      copyLegacySnapshots(join(sourceDir, entry.name), join(targetDir, entry.name));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const target = join(targetDir, entry.name);
    const hasJournal = existsSync(join(sourceDir, entry.name.slice(0, -'.json'.length) + '.events'));
    if (hasJournal || existsSync(target)) continue;
    try {
      copyFileSync(join(sourceDir, entry.name), target);
    } catch {
      // Migration is best-effort; existing legacy storage remains readable.
    }
  }
}

function migrateLegacyTaskListSnapshots(cwd: string, targetLogDir: string, env: NodeJS.ProcessEnv): void {
  if (env.OMC_TASK_LIST !== '1') return;
  try {
    const legacyLogDir = legacyTaskListLogDir(cwd, env);
    if (legacyLogDir) copyLegacySnapshots(legacyLogDir, targetLogDir);
  } catch {
    // Migration is best-effort; disabled or unwritable storage must not break callers.
  }
}

/**
 * Migrate legacy lists through the storage's own fold so stale journal events
 * are filtered by the same settled-event checks used on reads. An existing
 * normalized snapshot is authoritative and is never replaced.
 */
async function migrateLegacyTaskLists(cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  const targetLogDir = env.OMC_TASK_LIST_LOG_DIR;
  if (!targetLogDir || env.OMC_TASK_LIST !== '1') return;
  const normalizedLogDir = join(getOmcRoot(resolveTaskListAnchor(cwd, env), env), 'state', 'task-list');
  if (resolve(targetLogDir) !== resolve(normalizedLogDir)) return;
  const legacyLogDir = legacyTaskListLogDir(cwd, env);
  if (!legacyLogDir || resolve(legacyLogDir) === resolve(targetLogDir)) return;
  const library = await listLibrary();
  const legacyListsDir = join(legacyLogDir, 'lists');
  let sessions;
  try {
    sessions = readdirSync(legacyListsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return;
  }
  const legacyEnv = { ...env, OMC_TASK_LIST_LOG_DIR: legacyLogDir };
  for (const session of sessions) {
    const sessionDir = join(legacyListsDir, session.name);
    let files;
    try {
      files = readdirSync(sessionDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const keys = new Set<string>();
    for (const file of files) {
      if (file.isFile() && file.name.endsWith('.json')) keys.add(file.name.slice(0, -'.json'.length));
      else if (file.isDirectory() && file.name.endsWith('.events')) keys.add(file.name.slice(0, -'.events'.length));
    }
    for (const key of keys) {
      let targetPath: string | null;
      try {
        targetPath = library.listPath(session.name, key, env);
      } catch {
        continue;
      }
      if (!targetPath || existsSync(targetPath)) continue;
      let record: TaskListRecord | null;
      try {
        record = library.readList(session.name, key, legacyEnv);
      } catch {
        continue;
      }
      if (!record) continue;
      // The folded record still carries the journal's internal window fields;
      // the journal itself is not copied, so store the visible list as a
      // self-contained snapshot that future folds can use as their base.
      const snapshot = { ...(record as unknown as Record<string, unknown>) };
      delete snapshot.base;
      delete snapshot.base_name;
      delete snapshot.folded;
      delete snapshot.rev;
      try {
        mkdirSync(dirname(targetPath), { recursive: true });
        writeFileSync(targetPath, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      } catch {
        // A concurrent writer or failed migration leaves the legacy record readable.
      }
    }
  }
}

/**
 * The environment the list library reads. OMC_TASK_LIST and OMC_TASK_LIST_LOG_DIR come from the process environment and,
 * when that leaves them empty, from the env block of `settings` (default: settings.json of the Claude Code configuration
 * directory; null when there is no settings file). Without a log directory it is the task-list directory of the project's
 * state root, the directory the hooks use (hookEnv). Unlike jevEnvironment this keeps the two list names only.
 */
export function taskListEnv(
  cwd: string,
  processEnv: NodeJS.ProcessEnv = process.env,
  settings?: unknown,
): NodeJS.ProcessEnv {
  const block = settingsEnvBlock(settings === undefined ? readSettingsObject() : settings);
  const env: NodeJS.ProcessEnv = { ...processEnv };
  for (const name of LIST_ENV_NAMES) {
    const value = block[name];
    if (!env[name] && (typeof value === 'string' || typeof value === 'number')) env[name] = String(value);
  }
  if (!env.OMC_TASK_LIST_LOG_DIR) {
    const logDir = join(getOmcRoot(resolveTaskListAnchor(cwd, env), env), 'state', 'task-list');
    migrateLegacyTaskListSnapshots(cwd, logDir, env);
    env.OMC_TASK_LIST_LOG_DIR = logDir;
  }
  taskListCwdByEnv.set(env, cwd);
  return env;
}

/**
 * The list of one agent in a session, or null when the switch is off or there is no list. Nothing is imported or read
 * while the switch is off.
 */
export async function readAgentList(
  cwd: string,
  sessionId: string,
  key: string = MAIN_KEY,
  env: NodeJS.ProcessEnv = taskListEnv(cwd),
): Promise<TaskListRecord | null> {
  if (env.OMC_TASK_LIST !== '1') return null;
  const library = await listLibrary();
  await migrateLegacyTaskLists(cwd, env);
  return library.readList(sessionId, key, env);
}

/** The keys of the lists of a session: the names of its `.json` list files without the extension (main and one per agent). */
export async function listSessionKeys(
  sessionId: string,
  env: NodeJS.ProcessEnv,
  cwd: string | undefined = taskListCwdByEnv.get(env),
): Promise<string[]> {
  const library = await listLibrary();
  if (cwd) await migrateLegacyTaskLists(cwd, env);
  const path = library.listPath(sessionId, library.MAIN, env);
  if (!path) return [];
  return jsonFileNames(dirname(path)).map((name) => name.slice(0, -'.json'.length));
}

/** The session whose list file was modified last, or null when no session has a list. */
export async function newestListSession(env: NodeJS.ProcessEnv): Promise<string | null> {
  const library = await listLibrary();
  const cwd = taskListCwdByEnv.get(env);
  if (cwd) await migrateLegacyTaskLists(cwd, env);
  let newest: { sessionId: string; mtimeMs: number } | null = null;
  let sessions: string[];
  try {
    sessions = readdirSync(library.listsDir(env), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return null;
  }
  for (const sessionId of sessions) {
    const path = library.listPath(sessionId, library.MAIN, env);
    if (!path) continue;
    const dir = dirname(path);
    for (const name of jsonFileNames(dir)) {
      let mtimeMs: number;
      try {
        mtimeMs = statSync(join(dir, name)).mtimeMs;
      } catch {
        continue; // removed since it was listed
      }
      if (!newest || mtimeMs > newest.mtimeMs) newest = { sessionId, mtimeMs };
    }
  }
  return newest?.sessionId ?? null;
}

/**
 * The open items of a list. An item without a task id is open when its status says pending or in progress: the list is
 * the truth for it. An item with a task id (made by TaskCreate) is open only while the task store has that task
 * incomplete, because a TaskUpdate from another agent does not reach the list.
 */
export function openListItems(record: { items: readonly TaskListItem[] } | null, sessionId: string): TaskListItem[] {
  const items = record?.items ?? [];
  const openTaskIds = new Set(
    items.some((item) => item.id !== undefined)
      ? checkIncompleteTasks(sessionId).tasks.map((task) => task.id)
      : [],
  );
  return items.filter((item) =>
    item.id === undefined ? item.status === 'pending' || item.status === 'in_progress' : openTaskIds.has(item.id),
  );
}

/**
 * The todos the HUD shows. The transcript's todos come first; only when it has none does the HUD show the list of the main
 * thread (the switch is checked in readAgentList).
 */
export async function hudTodos(
  transcriptTodos: TodoItem[],
  cwd: string,
  sessionId: string | null,
  settings: unknown,
  processEnv: NodeJS.ProcessEnv = process.env,
): Promise<TodoItem[]> {
  if (transcriptTodos.length > 0 || !sessionId) return transcriptTodos;
  const record = await readAgentList(cwd, sessionId, MAIN_KEY, taskListEnv(cwd, processEnv, settings));
  return (record?.items ?? []).map((item) => ({ content: item.content, status: item.status }));
}
