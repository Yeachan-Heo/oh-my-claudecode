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

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync, unlinkSync } from 'fs';
import { homedir } from 'os';
import { dirname, isAbsolute, join, relative, resolve } from 'path';
import { getClaudeConfigDir } from './config-dir.mjs';

export const TOOLPRUNE_MCP_PREFIX = 'mcp__plugin_oh-my-claudecode_t__';

// Built-in tool candidates. Read, Edit, Write, Bash, Grep, Glob, Agent, Task, AskUserQuestion, TodoWrite and the web tools
// (named by skills/external-context) are never pruned; see TOOLPRUNE_NEVER_PRUNED.
const BUILTIN_CANDIDATES = ['NotebookEdit'];

// MCP tools of the OMC server (src/mcp/tool-registry.ts) that no skill, agent, command or AGENTS.md names. A parity test checks
// that every registry tool is either a candidate or in MCP_NEVER_PRUNED.
const MCP_CANDIDATES = [
  'lsp_prepare_rename', 'lsp_rename', 'lsp_code_actions', 'lsp_code_action_resolve', 'session_search',
  'shared_memory_write', 'shared_memory_read', 'shared_memory_list', 'shared_memory_delete', 'shared_memory_cleanup',
  'deepinit_manifest',
];

// MCP tools that are never pruned: the ones the skills, the agents, the commands and AGENTS.md name (the guidance tells the model
// to call them, python_repl is the only execution tool of the scientist agent), and the state, notepad, project-memory and
// skill-loader tools that mode lifecycles depend on. The task list tool is never pruned too.
const MCP_NEVER_PRUNED = [
  'lsp_hover', 'lsp_goto_definition', 'lsp_find_references', 'lsp_document_symbols', 'lsp_workspace_symbols', 'lsp_diagnostics',
  'lsp_diagnostics_directory', 'lsp_servers', 'ast_grep_search', 'ast_grep_replace', 'python_repl',
  'state_read', 'state_write', 'state_clear', 'state_list_active', 'state_get_status', 'state_migrate_non_git',
  'notepad_read', 'notepad_write_priority', 'notepad_write_working', 'notepad_write_manual', 'notepad_prune', 'notepad_stats',
  'project_memory_read', 'project_memory_write', 'project_memory_add_note', 'project_memory_add_directive',
  'trace_timeline', 'trace_summary',
  'wiki_ingest', 'wiki_query', 'wiki_lint', 'wiki_add', 'wiki_list', 'wiki_read', 'wiki_delete',
  'load_omc_skills_local', 'load_omc_skills_global', 'list_omc_skills',
];

export const TOOLPRUNE_CANDIDATES = [
  ...BUILTIN_CANDIDATES,
  ...MCP_CANDIDATES.map((name) => `${TOOLPRUNE_MCP_PREFIX}${name}`),
];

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
// The record of the deny rules this module added: the state directory of the project root, not OMC_STATE_DIR, so the hook and a shell
// that resolve that variable differently find the same record.
const RECORD_RELATIVE = join('.omc', 'state', 'toolprune-record.json');

/**
 * The project of a directory, the same for every directory below it: the workspace root (a .omc-workspace marker, searched below
 * the home directory), else the git root, else the directory itself. A session's statistics, its quiet window, its settings and its
 * record all use this root, so a call made in a subdirectory does not move the project.
 */
export function pruneProjectRoot(directory, env = process.env) {
  const start = resolve(directory);
  const home = resolve(homedir());
  const findUp = (marker, stopAt) => {
    for (let dir = start; ; dir = dirname(dir)) {
      if (dir === stopAt) return null;
      if (existsSync(join(dir, marker))) return dir;
      if (dirname(dir) === dir) return null;
    }
  };
  return (env.OMC_DISABLE_MULTIREPO !== '1' ? findUp('.omc-workspace', home) : null) ?? findUp('.git', null) ?? start;
}

/** The record of the deny rules this module added to a project: the state directory of the project root. */
export function pruneRecordFile(directory) {
  return join(pruneProjectRoot(directory), RECORD_RELATIVE);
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
 * Candidates no one of the newest `sessions` qualifying sessions of the project used. A session qualifies with at least
 * `minCalls` calls. Fewer qualifying sessions than `sessions` proposes nothing.
 */
export function proposeTools(stats, project, { sessions, minCalls }) {
  const qualifying = projectSessions(stats, project)
    .filter((session) => Number(session.total_calls || 0) >= minCalls)
    .slice(0, sessions);
  if (qualifying.length < sessions) return [];
  const used = new Set();
  for (const session of qualifying) {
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

// Reads a settings file. A file that is not a JSON object, or whose permissions.deny is not a list, is refused.
function readSettings(path) {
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

// A record entry: the settings file (a path relative to the project root, inside it) and the deny rules this module added to it.
function isOwnedFile(entry) {
  return isRecord(entry) && typeof entry.settings === 'string' && !isAbsolute(entry.settings)
    && !entry.settings.split(/[\\/]/).includes('..') && Array.isArray(entry.tools) && entry.tools.every((rule) => typeof rule === 'string');
}

// The deny rules this module added, per settings file of the project. A broken record is refused, because it would not know which rules
// are its own.
function readOwned(path) {
  if (!existsSync(path)) return { ok: true, files: [] };
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    if (isRecord(state) && Array.isArray(state.files) && state.files.every(isOwnedFile)) return { ok: true, files: state.files };
  } catch {
    // Handled below with the same message.
  }
  return { ok: false, message: 'the tool pruning record is not readable; nothing was changed' };
}

/**
 * Adds a deny rule for each tool that the settings file of `directory` (its .claude/settings.local.json: the directory the session
 * started in) do not already deny, and records those rules as this module's own in the record of the project root.
 * Returns { ok, added } or { ok: false, message } with no file changed.
 */
export function applyTools(directory, tools) {
  try {
    const root = pruneProjectRoot(directory);
    const record = join(root, RECORD_RELATIVE);
    const settingsFile = join(resolve(directory), SETTINGS_RELATIVE);
    const owner = relative(root, settingsFile);
    const owned = readOwned(record);
    if (!owned.ok) return owned;
    const current = readSettings(settingsFile);
    if (!current.ok) return current;
    const existing = new Set(current.deny);
    const added = [...new Set(tools)].filter((tool) => !existing.has(tool));
    if (added.length === 0) return { ok: true, added };
    const settings = { ...current.settings, permissions: { ...(current.settings.permissions ?? {}), deny: [...current.deny, ...added] } };
    const earlier = owned.files.find((file) => file.settings === owner)?.tools ?? [];
    const files = [
      ...owned.files.filter((file) => file.settings !== owner),
      { settings: owner, tools: [...new Set([...earlier, ...added])] },
    ];
    // The record goes first. If the settings write then fails, the record names rules the settings lack, and restore removes only
    // the rules that are there. The other order could leave rules in the settings that no record names.
    writeFileAtomic(record, `${JSON.stringify({ schemaVersion: 2, files }, null, 2)}\n`);
    writeFileAtomic(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
    return { ok: true, added };
  } catch (error) {
    return { ok: false, message: `tool pruning could not write the project settings: ${error.code ?? 'error'}` };
  }
}

/**
 * Removes only the deny rules this module added, in every settings file the record of the project names, then forgets them. Rules the
 * user wrote stay. Runs from any directory of the project.
 */
export function restoreTools(directory) {
  try {
    const root = pruneProjectRoot(directory);
    const record = join(root, RECORD_RELATIVE);
    const owned = readOwned(record);
    if (!owned.ok) return owned;
    const removed = [];
    for (const file of owned.files) {
      const settingsFile = join(root, file.settings);
      const current = readSettings(settingsFile);
      if (!current.ok) return current;
      const gone = current.deny.filter((rule) => file.tools.includes(rule));
      if (gone.length === 0) continue;
      const deny = current.deny.filter((rule) => !file.tools.includes(rule));
      writeFileAtomic(settingsFile, `${JSON.stringify({ ...current.settings, permissions: { ...current.settings.permissions, deny } }, null, 2)}\n`);
      removed.push(...gone);
    }
    rmSync(record, { force: true });
    return { ok: true, removed };
  } catch (error) {
    return { ok: false, message: `tool pruning could not write the project settings: ${error.code ?? 'error'}` };
  }
}

/**
 * SessionStart: in mode apply, write the proposal when the project has been quiet for the window. Returns the one-line
 * notice for the session start, or null when nothing was written or the mode is not apply.
 */
export function applyToolPruneAtSessionStart(projectDir, { env = process.env, statsFile, nowSec } = {}) {
  if (toolPruneMode(env) !== 'apply') return null;
  const root = pruneProjectRoot(projectDir, env);
  const thresholds = toolPruneThresholds(env);
  const stats = readStats(statsFile);
  if (!quietCheck(stats, root, { quietMinutes: thresholds.quietMinutes, nowSec }).ok) return null;
  const proposal = proposeTools(stats, root, thresholds);
  if (proposal.length === 0) return null;
  const result = applyTools(projectDir, proposal);
  if (!result.ok || result.added.length === 0) return null;
  return `[OMC] Tool pruning removed ${result.added.length} unused tool(s) from permissions.deny in .claude/settings.local.json. Undo with: omc toolprune restore (keep it undone by unsetting OMC_TOOLPRUNE)`;
}
