/* global process */
/**
 * Tool pruning (OMC_TOOLPRUNE=off|propose|apply). A candidate tool that no recent session of the project used is proposed
 * for a permissions.deny rule, which removes it from the model's context. The idea follows the TokenEconomizer README (MIT
 * licence); the defaults are a window of five sessions (OMC_TOOLPRUNE_SESSIONS) and twenty calls per session
 * (OMC_TOOLPRUNE_MIN_CALLS). A tool that the skills, the agents, the commands or AGENTS.md name is never a candidate: the
 * guidance tells the model to call it, and a mode may need it in a session that does not use it often.
 *
 * Every function here reads and writes files only; the hook and the CLI decide when to call them.
 */

import { mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, existsSync, unlinkSync } from 'fs';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';
import { getClaudeConfigDir } from './config-dir.mjs';
import { anchoredOmcRootSync, projectOwnOmcStatePath } from './state-root.mjs';

export const TOOLPRUNE_MCP_PREFIX = 'mcp__plugin_oh-my-claudecode_t__';

// Built-in tool candidates. Read, Edit, Write, Bash, Grep, Glob, Agent, Task, AskUserQuestion, TodoWrite and the web tools
// (named by skills/external-context) are never pruned; see TOOLPRUNE_NEVER_PRUNED.
const BUILTIN_CANDIDATES = ['NotebookEdit'];

// MCP tools of the OMC server (src/mcp/tool-registry.ts) that no skill, agent, command or AGENTS.md names. A parity test checks
// that every registry tool is either a candidate or in MCP_NEVER_PRUNED.
const MCP_CANDIDATES = [
  'lsp_prepare_rename', 'lsp_code_actions', 'lsp_code_action_resolve',
  'shared_memory_write', 'shared_memory_read', 'shared_memory_list', 'shared_memory_delete', 'shared_memory_cleanup',
  'deepinit_manifest',
];

// MCP tools that are never pruned: the ones the skills, the agents, the commands and AGENTS.md name (the guidance tells the model
// to call them, python_repl is the only execution tool of the scientist agent), and the state, notepad, project-memory and
// skill-loader tools that mode lifecycles depend on. The task list tool is never pruned too.
const MCP_NEVER_PRUNED = [
  'lsp_hover', 'lsp_goto_definition', 'lsp_find_references', 'lsp_document_symbols', 'lsp_workspace_symbols', 'lsp_diagnostics',
  'lsp_diagnostics_directory', 'lsp_servers', 'lsp_rename', 'ast_grep_search', 'ast_grep_replace', 'python_repl',
  'state_read', 'state_write', 'state_clear', 'state_list_active', 'state_get_status', 'state_migrate_non_git',
  'notepad_read', 'notepad_write_priority', 'notepad_write_working', 'notepad_write_manual', 'notepad_prune', 'notepad_stats',
  'project_memory_read', 'project_memory_write', 'project_memory_add_note', 'project_memory_add_directive',
  'trace_timeline', 'trace_summary', 'session_search',
  'wiki_ingest', 'wiki_query', 'wiki_lint', 'wiki_add', 'wiki_list', 'wiki_read', 'wiki_delete',
  'load_omc_skills_local', 'load_omc_skills_global', 'list_omc_skills',
];

export const TOOLPRUNE_CANDIDATES = [
  ...BUILTIN_CANDIDATES,
  ...MCP_CANDIDATES.map((name) => `${TOOLPRUNE_MCP_PREFIX}${name}`),
];

// The names that restore may print: the candidates, and lsp_rename, a candidate of older versions. Restore names them and never
// removes a rule for being one of them.
const KNOWN_TOOLPRUNE_NAMES = [...TOOLPRUNE_CANDIDATES, `${TOOLPRUNE_MCP_PREFIX}lsp_rename`];

export const TOOLPRUNE_NEVER_PRUNED = [
  'Read', 'Edit', 'Write', 'Bash', 'Grep', 'Glob', 'Agent', 'Task', 'AskUserQuestion', 'TodoWrite',
  'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop', 'WebSearch', 'WebFetch',
  ...MCP_NEVER_PRUNED.map((name) => `${TOOLPRUNE_MCP_PREFIX}${name}`),
  `${TOOLPRUNE_MCP_PREFIX}task_list`,
];

// A call made under the plain server name (mcp__t__, an install without the plugin prefix) is a call of the same tool.
function canonicalToolName(name) {
  return name.startsWith('mcp__t__') ? `${TOOLPRUNE_MCP_PREFIX}${name.slice('mcp__t__'.length)}` : name;
}

const SETTINGS_RELATIVE = join('.claude', 'settings.local.json');
// The record that a SessionStart write keeps in the same directory as its settings; a project-file record without the
// `sessionDirectory` marker is the older file that restore only reads to name.
const SESSION_RECORD_RELATIVE = join('.omc', 'state', 'toolprune.json');

function realpathOr(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// The nearest ancestor with a .omc-workspace file, stopping before the home directory.
function workspaceRootOf(start) {
  const home = resolve(homedir());
  let cursor = start;
  while (cursor !== home) {
    if (existsSync(join(cursor, '.omc-workspace'))) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
  return null;
}

/**
 * The project a directory belongs to: its workspace root, else its git top level, else the directory itself. The state
 * file, the settings file and the session statistics all use this one root, so a session run from a subdirectory of a
 * repository reads and writes the repository's entries.
 */
function projectRootOf(directory) {
  // A missing or non-text directory falls back to the process directory, as the hooks do for their own input.
  const start = realpathOr(resolve(typeof directory === 'string' && directory !== '' ? directory : process.cwd()));
  const workspace = workspaceRootOf(start);
  if (workspace) return realpathOr(workspace);
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: start, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000, env,
    }).trim();
    if (top) return realpathOr(top);
  } catch {
    // Not a git repository: the directory is the project.
  }
  return start;
}

/**
 * The file that records the deny rules this module added for one project. It sits under the state root: the anchored .omc root
 * inside git or a workspace, which several projects of that repository or workspace share, otherwise the project's own .omc. The
 * file name is the hash of the project's real path, so each project has its own record under that root.
 */
export function toolPruneRecordPath(projectDir) {
  let real;
  try {
    real = realpathSync.native(projectDir);
  } catch {
    real = resolve(projectDir);
  }
  const key = createHash('sha256').update(real).digest('hex');
  return join(anchoredOmcRootSync(projectDir) ?? join(projectDir, '.omc'), 'state', 'toolprune', `${key}.json`);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveInteger(raw, fallback) {
  return typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim()) ? Number(raw.trim()) : fallback;
}

/** 'off' unless OMC_TOOLPRUNE names 'propose' or 'apply'. */
export function toolPruneMode(env = process.env) {
  const value = env.OMC_TOOLPRUNE;
  return value === 'propose' || value === 'apply' ? value : 'off';
}

// The directory the session started in: CLAUDE_PROJECT_DIR when Claude Code sets it (hooks), else the working directory of the
// Claude Code process (CLAUDE_PID, see claudeProcessDir), else `directory`. The Bash tool gets CLAUDE_PID but not
// CLAUDE_PROJECT_DIR, and a `cd` moves the directory of a call but not the one of that process.
function sessionStartDir(directory, env) {
  const start = env.CLAUDE_PROJECT_DIR || claudeProcessDir(env) || directory;
  return typeof start === 'string' && start !== '' ? start : process.cwd();
}

/** The project key of the session statistics: the project root (see projectRootOf) of the session start directory. */
export function toolPruneProjectKey(directory, env = process.env) {
  return projectRootOf(sessionStartDir(directory, env));
}

/**
 * The directory whose .claude/settings.local.json and .omc/state/toolprune.json hold the rules of this session: the session
 * start directory itself, not its project root. Claude Code reads the project settings of the directory it started in, so a
 * rule written to a workspace or repository root above it would not reach the session.
 */
export function toolPruneSettingsDir(directory, env = process.env) {
  return realpathOr(resolve(sessionStartDir(directory, env)));
}

/**
 * The directories where restore looks for the rules this module added: the settings directory, and its project root, where
 * earlier versions wrote them.
 */
export function toolPruneRestoreDirs(directory, env = process.env) {
  const settingsDir = toolPruneSettingsDir(directory, env);
  return [...new Set([settingsDir, projectRootOf(settingsDir)])];
}

// The working directory of the Claude Code process named by CLAUDE_PID (Linux procfs only); null when it is not known.
function claudeProcessDir(env) {
  if (process.platform !== 'linux' || !/^[1-9]\d*$/.test(String(env.CLAUDE_PID || ''))) return null;
  try {
    const target = readlinkSync(`/proc/${env.CLAUDE_PID}/cwd`);
    return target.endsWith(' (deleted)') ? null : target;
  } catch {
    return null; // no such process, no access: the next link of the chain
  }
}

/** Sessions to look back over, calls a session needs to count, and the quiet window before SessionStart writes. */
export function toolPruneThresholds(env = process.env) {
  return {
    sessions: positiveInteger(env.OMC_TOOLPRUNE_SESSIONS, 5),
    minCalls: positiveInteger(env.OMC_TOOLPRUNE_MIN_CALLS, 20),
    quietMinutes: positiveInteger(env.OMC_TOOLPRUNE_QUIET_MINUTES, 60),
  };
}

/** The per-session statistics written by scripts/post-tool-verifier.mjs. A missing or broken file reads as no sessions. */
export function readStats(statsFile = join(getClaudeConfigDir(), '.session-stats.json')) {
  try {
    const stats = JSON.parse(readFileSync(statsFile, 'utf8'));
    if (isRecord(stats) && isRecord(stats.sessions)) return stats;
  } catch {
    // No statistics yet, or an unreadable file: nothing to propose.
  }
  return { sessions: {} };
}

// Sessions of one project, newest first.
function projectSessions(stats, project) {
  return Object.values(stats.sessions)
    .filter((session) => isRecord(session) && session.project === project)
    .sort((left, right) => activityOf(right) - activityOf(left));
}

function activityOf(session) {
  return Number(session.updated_at || session.started_at || 0);
}

/**
 * Candidates that no session of the project used since the oldest of the newest `sessions` qualifying sessions. A session
 * qualifies with at least `minCalls` calls; the calls only decide whether there are enough qualifying sessions, so a short
 * session newer than that window still counts as use. Fewer qualifying sessions than `sessions` proposes nothing.
 */
export function proposeTools(stats, project, { sessions, minCalls }) {
  const newestFirst = projectSessions(stats, project);
  const qualifying = newestFirst
    .filter((session) => Number(session.total_calls || 0) >= minCalls)
    .slice(0, sessions);
  if (qualifying.length < sessions) return [];
  const windowStart = activityOf(qualifying[qualifying.length - 1]);
  const used = new Set();
  for (const session of newestFirst) {
    if (activityOf(session) < windowStart) break;
    for (const [name, count] of Object.entries(session.tool_counts ?? {})) {
      if (Number(count) > 0) used.add(canonicalToolName(name));
    }
  }
  return TOOLPRUNE_CANDIDATES.filter((name) => !used.has(name));
}

/** Refuses while a session of the project was active less than `quietMinutes` ago. */
export function quietCheck(stats, project, { quietMinutes, nowSec = Math.floor(Date.now() / 1000) }) {
  const sessions = projectSessions(stats, project);
  if (sessions.length === 0) return { ok: true };
  const agoSec = nowSec - activityOf(sessions[0]);
  if (agoSec >= quietMinutes * 60) return { ok: true };
  const minutes = Math.floor(agoSec / 60);
  const when = minutes < 1 ? 'less than a minute ago' : `${minutes} minutes ago`;
  return {
    ok: false,
    message: `a session of this project was active ${when}; tool pruning waits until no session has been active for ${quietMinutes} minutes (OMC_TOOLPRUNE_QUIET_MINUTES)`,
  };
}

function writeFileAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* the temp file may not exist */ }
    throw error;
  }
}

// Reads the project settings. A file that is not a JSON object, or whose permissions.deny is not a list, is refused.
function readSettings(projectDir) {
  const path = join(projectDir, SETTINGS_RELATIVE);
  if (!existsSync(path)) return { ok: true, settings: {}, deny: [] };
  let settings;
  try {
    settings = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { ok: false, message: `${SETTINGS_RELATIVE} is not valid JSON; nothing was changed` };
  }
  if (!isRecord(settings) || (settings.permissions !== undefined && !isRecord(settings.permissions))) {
    return { ok: false, message: `${SETTINGS_RELATIVE} has no object at its root or in permissions; nothing was changed` };
  }
  const deny = settings.permissions?.deny ?? [];
  if (!Array.isArray(deny) || !deny.every((rule) => typeof rule === 'string')) {
    return { ok: false, message: `${SETTINGS_RELATIVE} has permissions.deny that is not a list of strings; nothing was changed` };
  }
  return { ok: true, settings, deny };
}

// The deny rules this module added in the project, as the record under the state root lists them. A broken record is refused,
// because it would not know which rules are its own.
function readOwned(projectDir) {
  const tools = readRecordFile(toolPruneRecordPath(projectDir));
  if (tools === null) return { ok: false, message: 'the tool pruning record is not readable; nothing was changed' };
  return { ok: true, tools };
}

// The tools that one record file lists: [] when there is no file, null when the file is not a record.
function readRecordFile(path) {
  if (!existsSync(path)) return [];
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    if (isRecord(state) && Array.isArray(state.tools) && state.tools.every((rule) => typeof rule === 'string')) return state.tools;
  } catch {
    // Not valid JSON: the caller refuses.
  }
  return null;
}

const isKnownName = (rule) => KNOWN_TOOLPRUNE_NAMES.includes(rule);

// The known names that a file an older version wrote at <project>/.omc/state/toolprune.json lists. The file is only read: its content is
// untrusted, so the result holds this module's own names that the file matches, never text from the file. A file that is not a regular
// file, is larger than 1 MiB or is not a record names nothing.
const OLDER_RECORD_MAX_BYTES = 1024 * 1024;

function olderRecordNames(projectDir) {
  const path = projectOwnOmcStatePath(projectDir, 'toolprune.json');
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > OLDER_RECORD_MAX_BYTES) return [];
    const state = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(state) || !Array.isArray(state.tools) || state.sessionDirectory === true) return [];
    return KNOWN_TOOLPRUNE_NAMES.filter((name) => state.tools.includes(name));
  } catch {
    return [];
  }
}

// Forgets the record under the state root, once its rules are restored.
function forgetRecord(projectDir) {
  rmSync(toolPruneRecordPath(projectDir), { force: true });
}

// The SessionStart record in the session's own directory, when its marker identifies it as this module's current record.
// A project file without the marker is the older one, which restore only reads to name and never removes.
function readSessionRecord(projectDir) {
  const path = join(projectDir, SESSION_RECORD_RELATIVE);
  if (!existsSync(path)) return { ok: true, tools: [], present: false };
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    if (isRecord(state) && state.sessionDirectory === true && Array.isArray(state.tools) && state.tools.every((rule) => typeof rule === 'string')) {
      return { ok: true, tools: state.tools, present: true };
    }
  } catch {
    // A broken older file is read as the older file: restore names nothing from it and leaves it untouched.
  }
  return { ok: true, tools: [], present: false };
}

// Puts the ownership file back as it was before the failed call (removed when it did not exist), so a rule the user writes
// later is not taken for one of this module's own.
function restoreOwnershipFile(path, previous) {
  try {
    if (previous === null) rmSync(path, { force: true });
    else writeFileAtomic(path, previous);
  } catch {
    // The settings error is reported by the caller; a stale ownership file only delays the removal of a rule.
  }
}

/**
 * Adds a deny rule for each tool that the settings do not already deny, and records those rules as this module's own.
 * Returns { ok, added } or { ok: false, message } with no file changed.
 */
function applyToolsTo(projectDir, tools, ownPath, extra) {
  try {
    const owned = readOwned(projectDir);
    if (!owned.ok) return owned;
    const current = readSettings(projectDir);
    if (!current.ok) return current;
    const existing = new Set(current.deny);
    const added = [...new Set(tools)].filter((tool) => !existing.has(tool));
    if (added.length === 0) return { ok: true, added };
    // The ownership file goes first: if the settings write then fails, restore still finds the rules it owns.
    const previousOwn = existsSync(ownPath) ? readFileSync(ownPath, 'utf8') : null;
    const ownTools = [...new Set([...owned.tools, ...added])];
    writeFileAtomic(ownPath, `${JSON.stringify({ schemaVersion: 1, tools: ownTools, ...extra }, null, 2)}\n`);
    const settings = { ...current.settings, permissions: { ...(current.settings.permissions ?? {}), deny: [...current.deny, ...added] } };
    try {
      writeFileAtomic(join(projectDir, SETTINGS_RELATIVE), `${JSON.stringify(settings, null, 2)}\n`);
    } catch (error) {
      restoreOwnershipFile(ownPath, previousOwn);
      throw error;
    }
    return { ok: true, added };
  } catch (error) {
    return { ok: false, message: `tool pruning could not write the project settings: ${error.code ?? 'error'}` };
  }
}

export function applyTools(projectDir, tools) {
  return applyToolsTo(projectDir, tools, toolPruneRecordPath(projectDir), {});
}

// SessionStart writes the rules of the session's start directory; its record stays beside those settings.
function applyToolsForSessionStart(projectDir, tools) {
  return applyToolsTo(projectDir, tools, join(projectDir, SESSION_RECORD_RELATIVE), { sessionDirectory: true });
}

/**
 * Removes only the deny rules this module added, then forgets them. Rules the user wrote stay. The older project file is only read:
 * `legacy` names the known rules it lists that the settings still deny, and restore removes none of them. With no record at all,
 * `unrecorded` names the known rules the settings deny (apart from `legacy`): restore cannot tell them from the user's own.
 */
function restoreToolsIn(projectDir) {
  try {
    const owned = readOwned(projectDir);
    if (!owned.ok) return owned;
    const session = readSessionRecord(projectDir);
    const tools = [...new Set([...owned.tools, ...session.tools])];
    const older = olderRecordNames(projectDir);
    if (tools.length === 0) {
      const settings = readSettings(projectDir);
      forgetRecord(projectDir);
      if (session.present) rmSync(join(projectDir, SESSION_RECORD_RELATIVE), { force: true });
      const deny = settings.ok ? settings.deny : [];
      const legacy = older.filter((rule) => deny.includes(rule));
      return { ok: true, removed: [], unrecorded: deny.filter((rule) => isKnownName(rule) && !legacy.includes(rule)), legacy };
    }
    const current = readSettings(projectDir);
    if (!current.ok) return current;
    const removed = current.deny.filter((rule) => tools.includes(rule));
    let deny = current.deny;
    if (removed.length > 0) {
      deny = current.deny.filter((rule) => !tools.includes(rule));
      const settings = { ...current.settings, permissions: { ...current.settings.permissions, deny } };
      writeFileAtomic(join(projectDir, SETTINGS_RELATIVE), `${JSON.stringify(settings, null, 2)}\n`);
    }
    forgetRecord(projectDir);
    if (session.present) rmSync(join(projectDir, SESSION_RECORD_RELATIVE), { force: true });
    return { ok: true, removed, unrecorded: [], legacy: older.filter((rule) => deny.includes(rule)) };
  } catch (error) {
    return { ok: false, message: `tool pruning could not write the project settings: ${error.code ?? 'error'}` };
  }
}

// Accepts one directory or a list of directories (the session directory and its project root).
export function restoreTools(projectDirOrDirs) {
  const isList = Array.isArray(projectDirOrDirs);
  const dirs = isList ? projectDirOrDirs : [projectDirOrDirs];
  const removed = [];
  const unrecorded = [];
  const legacy = [];
  for (const dir of dirs) {
    const result = restoreToolsIn(dir);
    if (!result.ok) {
      const message = isList ? `${dir}: ${result.message}` : result.message;
      return { ok: false, message, removed };
    }
    removed.push(...result.removed);
    unrecorded.push(...(result.unrecorded ?? []));
    legacy.push(...(result.legacy ?? []));
  }
  if (!isList) return { ok: true, removed, unrecorded, legacy };
  return { ok: true, removed, ...(unrecorded.length > 0 ? { unrecorded } : {}), ...(legacy.length > 0 ? { legacy } : {}) };
}

/**
 * SessionStart: in mode apply, write the proposal when the project has been quiet for the window. Returns the one-line
 * notice for the session start, or null when nothing was written or the mode is not apply.
 */
export function applyToolPruneAtSessionStart(directory, { env = process.env, statsFile, nowSec } = {}) {
  if (toolPruneMode(env) !== 'apply') return null;
  const project = toolPruneProjectKey(directory, env);
  const thresholds = toolPruneThresholds(env);
  const stats = readStats(statsFile);
  if (!quietCheck(stats, project, { quietMinutes: thresholds.quietMinutes, nowSec }).ok) return null;
  const proposal = proposeTools(stats, project, thresholds);
  if (proposal.length === 0) return null;
  const result = applyToolsForSessionStart(toolPruneSettingsDir(directory, env), proposal);
  if (!result.ok || result.added.length === 0) return null;
  return `[OMC] Tool pruning removed ${result.added.length} unused tool(s) from permissions.deny in .claude/settings.local.json. Undo with: omc toolprune restore (keep it undone by unsetting OMC_TOOLPRUNE)`;
}
