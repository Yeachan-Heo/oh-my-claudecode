/* global process */
// Limit on the background tasks of a session (opt-in: permissions.maxBackgroundTasks in a config file, or OMC_MAX_BACKGROUND_TASKS, which wins).
//
// A background call takes a slot in three steps, each run by the hook that sees that step:
//  - PreToolUse (pre-tool-enforcer.mjs) reserves a slot only when its decision is not a deny, under the file lock: the count and the reservation
//    are one step, so two parallel calls cannot both pass. A reservation is keyed by tool_use_id and expires after RESERVATION_TTL_MS.
//  - PostToolUse (post-tool-verifier.mjs) turns the reservation into a running record when the host's response names the task (an async
//    agent with its agentId, a background Bash command with its task id), or drops the reservation when the call ran in the foreground.
//    A response without an id records nothing: the call passes uncounted.
//  - PostToolUseFailure (post-tool-use-failure.mjs) drops the reservation of a failed call.
// The ends: SubagentStop drops the record of its own agent_id. Stop (and SubagentStop, when it carries background_tasks) keeps a running
// record only while the host lists its id as running; the record is refreshed then. Without a task list from the host a record expires after
// SLOT_TTL_MS. A reservation expires after RESERVATION_TTL_MS whatever the host says.
// One file per session: <omcRoot>/state/sessions/<session>/background-tasks.json, a JSON array of reservations and running records.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripJsoncComments } from './agent-model-config.mjs';
import { AGENT_ID_PATTERN, sessionDirPath } from './agent-result-store.mjs';
import { atomicWriteFileSync, withStateFileLockSync } from './atomic-write.mjs';

export const BACKGROUND_LIMIT_KEY = 'permissions.maxBackgroundTasks';
export const BACKGROUND_LIMIT_ENV = 'OMC_MAX_BACKGROUND_TASKS';
/** The largest limit taken, as the config loader takes it. */
export const BACKGROUND_LIMIT_MAX = 50;
/** A running record with no task list from the host is dropped after this long. */
export const BACKGROUND_SLOT_TTL_MS = 30 * 60 * 1000;
/** A reservation whose PostToolUse or PostToolUseFailure never came is dropped after this long. */
export const BACKGROUND_RESERVATION_TTL_MS = 60 * 1000;
export const BACKGROUND_TASKS_FILE = 'background-tasks.json';

const BASH_LAUNCH_TEXT = /^\s*Command running in background with ID: ([A-Za-z0-9_-]{1,128})\. Output is being written to: [^\n]*$/;
const AGENT_LAUNCH_TEXT = /^\s*Async agent launched successfully\.?\s*\nagentId: ([A-Za-z0-9_-]{1,128})\s*$/;

function validLimit(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= BACKGROUND_LIMIT_MAX ? value : null;
}

// The user config file as the scripts read it (scripts/lib/external-llm.mjs).
function userConfigFile(env) {
  const configDir = process.platform === 'win32'
    ? env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    : env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(configDir, 'claude-omc', 'config.jsonc');
}

// The limit one config file sets, or null. The file is read raw: a file that cannot be read or parsed sets nothing.
function fileLimit(path) {
  if (!existsSync(path)) return null;
  try {
    return validLimit(JSON.parse(stripJsoncComments(readFileSync(path, 'utf8')))?.permissions?.maxBackgroundTasks);
  } catch {
    return null;
  }
}

/**
 * The limit and the key that sets it, or null when no limit is set. The variable wins over the files. The project config (CLAUDE_PROJECT_DIR,
 * `cwd`, the process directory) wins over the user config, as in the config loader. A value the loader does not take (not an integer from 1
 * to 50) sets nothing.
 */
export function backgroundTaskLimit(cwd, env = process.env) {
  const raw = env[BACKGROUND_LIMIT_ENV];
  const fromEnv = typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? validLimit(Number(raw)) : null;
  if (fromEnv !== null) return { limit: fromEnv, key: BACKGROUND_LIMIT_ENV };
  for (const dir of [env.CLAUDE_PROJECT_DIR, cwd, process.cwd()].filter(Boolean)) {
    const limit = fileLimit(join(dir, '.claude', 'omc.jsonc'));
    if (limit !== null) return { limit, key: BACKGROUND_LIMIT_KEY };
  }
  const limit = fileLimit(userConfigFile(env));
  return limit === null ? null : { limit, key: BACKGROUND_LIMIT_KEY };
}

/**
 * Whether a call is one the limit counts: a Bash or PowerShell call with run_in_background true, or an Agent or Task call that is not
 * run_in_background false (the host runs a subagent in the background by default). The hooks repeat this rule as a cheap pre-check before
 * they import this module; keep the two in step.
 */
export function isBackgroundCandidate(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return false;
  if (toolName === 'Bash' || toolName === 'PowerShell') return toolInput.run_in_background === true;
  if (toolName === 'Agent' || toolName === 'Task') return toolInput.run_in_background !== false;
  return false;
}

/** The reason of the refusal of a call when the slots are full: the count, the key that sets the limit and the true ends of a slot. */
export function backgroundLimitReason({ count, limit, key }) {
  return `Background task limit reached (${count}/${limit}, set by ${key}). A background call holds a slot while the host lists it as running: `
    + `a subagent frees its slot at its SubagentStop, a Bash command at a Stop whose task list omits it. With no task list from the host, a slot is freed after 30 minutes. `
    + 'Wait for a running task, or raise the limit.';
}

// The state file of a session, or undefined when the session id is not safe for a directory name.
function stateFile(omcRoot, sessionId) {
  return sessionDirPath(omcRoot, sessionId, BACKGROUND_TASKS_FILE);
}

function isEntry(entry) {
  if (entry === null || typeof entry !== 'object' || typeof entry.at !== 'number' || !Number.isFinite(entry.at)) return false;
  if (entry.state === 'reserved') return typeof entry.toolUseId === 'string';
  return entry.state === 'running' && typeof entry.id === 'string' && (entry.kind === 'agent' || entry.kind === 'bash');
}

// A file that cannot be read or parsed holds no entries, so the call passes.
function readEntries(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
  } catch {
    return [];
  }
}

function writeEntries(file, entries) {
  atomicWriteFileSync(file, JSON.stringify(entries, null, 2));
}

function isLive(entry, now) {
  const ttl = entry.state === 'reserved' ? BACKGROUND_RESERVATION_TTL_MS : BACKGROUND_SLOT_TTL_MS;
  return now - entry.at < ttl;
}

// The text of a tool response: a string, or the text blocks of an object's content array.
function responseText(response) {
  if (typeof response === 'string') return response;
  if (response && typeof response === 'object' && Array.isArray(response.content)) {
    return response.content
      .filter((block) => block && typeof block === 'object' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  return '';
}

function safeId(value) {
  return typeof value === 'string' && AGENT_ID_PATTERN.test(value) ? value : null;
}

/**
 * The id the host gave a background launch, from the structured response first and from the whole text of the response last (a command's
 * output that merely contains the sentence is not a launch). Null when the response names no task.
 */
export function launchOf(toolName, response) {
  const agent = toolName === 'Agent' || toolName === 'Task';
  if (agent) {
    if (response && typeof response === 'object' && response.status === 'async_launched') {
      const id = safeId(response.agentId);
      if (id !== null) return { id, kind: 'agent' };
    }
    const match = responseText(response).match(AGENT_LAUNCH_TEXT);
    return match ? { id: match[1], kind: 'agent' } : null;
  }
  if (response && typeof response === 'object') {
    const id = safeId(response.backgroundTaskId);
    if (id !== null) return { id, kind: 'bash' };
  }
  const match = responseText(response).match(BASH_LAUNCH_TEXT);
  return match ? { id: match[1], kind: 'bash' } : null;
}

/**
 * Takes a reservation for a background call at PreToolUse, under the lock, when the live entries leave a free slot. Returns
 * { taken: true, toolUseId } (the id the reservation is keyed by, generated when the call carries none), { taken: false, count, limit, key } when the slots are full, or null when nothing was decided (not a background call, an
 * unsafe session id or a busy lock): the call then passes.
 */
export function reserveBackgroundSlot({ omcRoot, sessionId, setting, toolName, toolInput, toolUseId }, now = Date.now()) {
  if (!isBackgroundCandidate(toolName, toolInput)) return null;
  const file = stateFile(omcRoot, sessionId);
  if (file === undefined) return null;
  mkdirSync(dirname(file), { recursive: true });
  const id = toolUseId ?? randomUUID();
  const locked = withStateFileLockSync(file, () => {
    const live = readEntries(file).filter((entry) => isLive(entry, now));
    if (live.length >= setting.limit) return { taken: false, count: live.length, limit: setting.limit, key: setting.key };
    writeEntries(file, [...live, { state: 'reserved', toolUseId: id, at: now }]);
    return { taken: true, toolUseId: id };
  });
  return locked.acquired ? locked.value : null;
}

/**
 * At PostToolUse: the reservation of the call becomes a running record when the response names the task, and is dropped otherwise (the call
 * ran in the foreground, or its response has no id). A response with no id records nothing. Writes nothing when nothing changes.
 */
export function settleBackgroundLaunch({ omcRoot, sessionId, toolName, toolInput, toolUseId, response }, now = Date.now()) {
  if (!isBackgroundCandidate(toolName, toolInput)) return;
  const file = stateFile(omcRoot, sessionId);
  if (file === undefined) return;
  const launch = launchOf(toolName, response);
  if (launch === null && !existsSync(file)) return;
  mkdirSync(dirname(file), { recursive: true });
  withStateFileLockSync(file, () => {
    const kept = readEntries(file).filter((entry) => isLive(entry, now) && !(
      (toolUseId !== undefined && entry.state === 'reserved' && entry.toolUseId === toolUseId)
      || (launch !== null && entry.state === 'running' && entry.id === launch.id)
    ));
    writeEntries(file, launch === null ? kept : [...kept, { state: 'running', id: launch.id, kind: launch.kind, toolUseId, at: now }]);
  });
}

/** At PostToolUseFailure: drops the reservation of a failed call. Writes nothing when the session has no state file. */
export function releaseBackgroundReservation({ omcRoot, sessionId, toolUseId }) {
  if (typeof toolUseId !== 'string') return;
  const file = stateFile(omcRoot, sessionId);
  if (file === undefined || !existsSync(file)) return;
  withStateFileLockSync(file, () => {
    const entries = readEntries(file);
    const kept = entries.filter((entry) => !(entry.state === 'reserved' && entry.toolUseId === toolUseId));
    if (kept.length !== entries.length) writeEntries(file, kept);
  });
}

/** At SubagentStop: drops the running record of this agent. Writes nothing when no record matches. */
export function releaseAgentRecord({ omcRoot, sessionId, agentId }) {
  const file = stateFile(omcRoot, sessionId);
  if (file === undefined || !existsSync(file) || typeof agentId !== 'string') return;
  withStateFileLockSync(file, () => {
    const entries = readEntries(file);
    const kept = entries.filter((entry) => !(entry.state === 'running' && entry.kind === 'agent' && entry.id === agentId));
    if (kept.length !== entries.length) writeEntries(file, kept);
  });
}

/**
 * At Stop, and at SubagentStop when it carries background_tasks. With a task list: a running record stays, and is refreshed, only while the
 * host lists its id as running; every other record goes. Without a list (not an array): running records expire after SLOT_TTL_MS. Reservations
 * expire after RESERVATION_TTL_MS in both cases. Called only with the limit set and the state file present.
 */
export function reconcileWithHost(omcRoot, sessionId, hostTasks, now = Date.now()) {
  const file = stateFile(omcRoot, sessionId);
  if (file === undefined || !existsSync(file)) return;
  const running = Array.isArray(hostTasks)
    ? hostTasks.filter((task) => task && typeof task === 'object' && task.status === 'running' && typeof task.id === 'string')
    : null;
  withStateFileLockSync(file, () => {
    const next = readEntries(file).flatMap((entry) => {
      if (entry.state === 'reserved' || running === null) return isLive(entry, now) ? [entry] : [];
      return running.some((task) => task.id === entry.id) ? [{ ...entry, at: now }] : [];
    });
    writeEntries(file, next);
  });
}
